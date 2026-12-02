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
import { GroundCoverLayer, GroundCoverSurface } from "../../.test-dist/render/foliage/GroundCover.js";
import { GROUND_COVER_IDENTITY_SENTINEL } from "../../.test-dist/shaders/foliage/ground_cover.js";
import { IMPOSTOR_IDENTITY_SENTINEL } from "../../.test-dist/shaders/foliage/octahedral_impostor.js";
import { unpackTemporalSeedCpu } from "../../.test-dist/gpu/FinalPixelAbi.js";
import { mat4Invert } from "../../.test-dist/core/math/Mat4.js";

/**
 * M3 Real-GPU Production Oracle (`foliage-ground-scatter`):
 * Verifies Channel B Procedural GPU Ground-Cover end-to-end inside the full
 * production Renderer (Scopes 332/333/334/335 + 299 + NativeSurface + Impostor):
 * - M3-G3: V1 GpuScene isolation, density mask exclusion, heightfield rolling hills
 *   + steep slope culling, zero swimming, dual-LOD indirect compaction.
 * - M3-G4: Filament backlit subsurface gain >= 1.35x, TemporalSeed motion precision
 *   P95 <= 0.25 px, active wind motion vectors, identity sentinel 0xfffffffd, and
 *   unified depth occlusion across VG foreground box + Grass + Impostor tree.
 */

function createHeightfieldMesh(width, height, originX, originZ, sizeX, sizeZ, worldHeights) {
  const positions = new Float32Array(width * height * 3);
  const normals = new Float32Array(width * height * 3);
  const uvs = new Float32Array(width * height * 2);
  const indices = [];

  const getH = (ix, iz) => {
    const cx = Math.min(width - 1, Math.max(0, ix));
    const cz = Math.min(height - 1, Math.max(0, iz));
    return worldHeights[cz * width + cx];
  };
  const dx = sizeX / (width - 1);
  const dz = sizeZ / (height - 1);

  for (let iz = 0; iz < height; iz++) {
    for (let ix = 0; ix < width; ix++) {
      const idx = iz * width + ix;
      const wx = originX + ix * dx;
      const wz = originZ + iz * dz;
      const wy = getH(ix, iz);
      positions[idx * 3] = wx;
      positions[idx * 3 + 1] = wy;
      positions[idx * 3 + 2] = wz;
      const hL = getH(ix - 1, iz);
      const hR = getH(ix + 1, iz);
      const hD = getH(ix, iz - 1);
      const hU = getH(ix, iz + 1);
      const nx = -(hR - hL) / (2 * dx);
      const ny = 1;
      const nz = -(hU - hD) / (2 * dz);
      const inv = 1 / Math.hypot(nx, ny, nz);
      normals[idx * 3] = nx * inv;
      normals[idx * 3 + 1] = ny * inv;
      normals[idx * 3 + 2] = nz * inv;
      uvs[idx * 2] = ix / (width - 1);
      uvs[idx * 2 + 1] = iz / (height - 1);
    }
  }
  for (let iz = 0; iz < height - 1; iz++) {
    for (let ix = 0; ix < width - 1; ix++) {
      const a = iz * width + ix;
      const b = a + 1;
      const c = a + width;
      const d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }

  const builder = new GeometryBuilder();
  builder.name = "OracleRollingTerrain";
  builder.index = Attribute.from(new Uint32Array(indices), 1, "index");
  builder.addAttribute(Attribute.from(positions, 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(normals, 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(uvs, 2, GeometryAttribute.Uv0));
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: "m3-oracle-rolling-terrain" }));
}

function createSimplePineGeometry() {
  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];
  const segs = 16;
  const pushCone = (y0, y1, r0, r1) => {
    const base = positions.length / 3;
    const dr = r0 - r1;
    const dh = y1 - y0;
    const len = Math.hypot(dr, dh) || 1;
    for (let i = 0; i <= segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      const c = Math.cos(a);
      const s = Math.sin(a);
      positions.push(c * r0, y0, s * r0, c * r1, y1, s * r1);
      normals.push(c * (dh / len), dr / len, s * (dh / len), c * (dh / len), dr / len, s * (dh / len));
      uvs.push(i / segs, 0, i / segs, 1);
    }
    for (let i = 0; i < segs; i++) {
      const k = base + i * 2;
      indices.push(k, k + 1, k + 2, k + 1, k + 3, k + 2);
    }
  };
  pushCone(0, 2.2, 0.35, 0.25);
  pushCone(1.8, 7.5, 2.4, 0.05);
  const builder = new GeometryBuilder();
  builder.name = "OracleSimplePine";
  builder.index = Attribute.from(new Uint32Array(indices), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(positions), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(normals), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(new Float32Array(uvs), 2, GeometryAttribute.Uv0));
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: "m3-oracle-simple-pine" }));
}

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

async function readTextureRgba32Uint(device, texture, width, height) {
  const bytesPerRow = Math.ceil((width * 16) / 256) * 256;
  const staging = device.createBuffer({
    size: bytesPerRow * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    const enc = device.createCommandEncoder();
    enc.copyTextureToBuffer({ texture }, { buffer: staging, bytesPerRow }, [width, height, 1]);
    device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const raw = new Uint8Array(staging.getMappedRange());
    const out = new Uint32Array(width * height * 4);
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    for (let y = 0; y < height; y++) {
      const off = y * bytesPerRow;
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        out[i] = dv.getUint32(off + x * 16, true);
        out[i + 1] = dv.getUint32(off + x * 16 + 4, true);
        out[i + 2] = dv.getUint32(off + x * 16 + 8, true);
        out[i + 3] = dv.getUint32(off + x * 16 + 12, true);
      }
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
    size: bytesPerRow * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    const enc = device.createCommandEncoder();
    enc.copyTextureToBuffer({ texture }, { buffer: staging, bytesPerRow }, [width, height, 1]);
    device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const raw = new Uint8Array(staging.getMappedRange());
    const out = new Uint32Array(width * height * 2);
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    for (let y = 0; y < height; y++) {
      const off = y * bytesPerRow;
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 2;
        out[i] = dv.getUint32(off + x * 8, true);
        out[i + 1] = dv.getUint32(off + x * 8 + 4, true);
      }
    }
    staging.unmap();
    return out;
  } finally {
    staging.destroy();
  }
}

async function readIndirectCounts(device, indirectBuf) {
  const staging = device.createBuffer({
    size: 40,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    const enc = device.createCommandEncoder();
    enc.copyBufferToBuffer(indirectBuf, 0, staging, 0, 40);
    device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const u32 = new Uint32Array(staging.getMappedRange().slice(0));
    staging.unmap();
    return {
      highCount: u32[1],
      lowCount: u32[6],
      total: u32[1] + u32[6]
    };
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

function transformVec4(m, x, y, z, w) {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12] * w,
    m[1] * x + m[5] * y + m[9] * z + m[13] * w,
    m[2] * x + m[6] * y + m[10] * z + m[14] * w,
    m[3] * x + m[7] * y + m[11] * z + m[15] * w
  ];
}

function multiplyMat4(a, b) {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[0 * 4 + r] * b[c * 4 + 0] +
        a[1 * 4 + r] * b[c * 4 + 1] +
        a[2 * 4 + r] * b[c * 4 + 2] +
        a[3 * 4 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

function lumaStatsOnSentinel(pixels, idData, width, height, sentinel, x0 = 0, y0 = 0, x1 = width, y1 = height) {
  let count = 0;
  let sumLuma = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = y * width + x;
      if (idData[idx * 4] === sentinel) {
        const r = pixels[idx * 4] / 255;
        const g = pixels[idx * 4 + 1] / 255;
        const b = pixels[idx * 4 + 2] / 255;
        sumLuma += 0.2126 * r + 0.7152 * g + 0.0722 * b;
        count++;
      }
    }
  }
  return { count, meanLuma: count > 0 ? sumLuma / count : 0 };
}

export async function runFoliageGroundScatterGpu() {
  const W = 512;
  const H = 384;
  const errors = [];
  const images = [];

  const renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1.6,
    enableVsm: true,
    enablePhysicalEnvironment: true,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    globalIllumination: { enabled: false }
  });
  const context = new OffscreenCanvas(W, H).getContext("webgpu");
  await renderer.initialize({ context });
  renderer.device.addEventListener("uncapturederror", (e) => errors.push(`M3-GC: ${e.error.message}`));
  renderer.resize(W, H);
  renderer.fsr3_enabled = false;
  renderer.bloom_enabled = false;
  renderer.temporal_jitter_enabled = false;

  const target = renderer.device.createTexture({
    label: "M3 ground cover oracle target",
    size: [W, H],
    format: "rgba8unorm",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
  });

  const scene = new Scene();
  scene.physical_environment.setSource("physical");
  scene.physical_environment.setSolarEnabled(true);
  const setSunDir = (dir, irr = [5.2, 4.9, 4.4]) => {
    const len = Math.hypot(dir[0], dir[1], dir[2]) || 1;
    scene.physical_environment.setSun([dir[0] / len, dir[1] / len, dir[2] / len], irr);
  };
  setSunDir([0.4, 0.55, -0.733]);

  // Rolling heightfield with a deliberate >70 deg cliff on x > 6 and density=0 bare path on x in [-6, -2.5]
  const hfW = 128;
  const hfH = 128;
  const sizeX = 120;
  const sizeZ = 120;
  const originX = -60;
  const originZ = -60;
  const worldHeights = new Float32Array(hfW * hfH);
  const densityData = new Uint8Array(hfW * hfH * 4);
  for (let iz = 0; iz < hfH; iz++) {
    for (let ix = 0; ix < hfW; ix++) {
      const wx = originX + (ix / (hfW - 1)) * sizeX;
      const wz = originZ + (iz / (hfH - 1)) * sizeZ;
      let y = Math.sin(wx * 0.14) * Math.cos(wz * 0.12) * 0.85;
      if (wx > 6) {
        y += Math.min(10, (wx - 6) * 3.5);
      }
      worldHeights[iz * hfW + ix] = y;
      const inPath = wx > -6.0 && wx < -2.5;
      const d = inPath ? 0 : 255;
      const o = (iz * hfW + ix) * 4;
      densityData[o] = d;
      densityData[o + 1] = d;
      densityData[o + 2] = d;
      densityData[o + 3] = 255;
    }
  }

  const terrainGeo = createHeightfieldMesh(hfW, hfH, originX, originZ, sizeX, sizeZ, worldHeights);
  const terrainMat = new StandardMaterial();
  terrainMat.diffuse_color.set(0.24, 0.19, 0.12, 1);
  terrainMat.roughness_factor = 0.92;
  const terrainMesh = new Mesh(terrainGeo, terrainMat);
  terrainMesh.receiveShadow = true;
  scene.add(terrainMesh);

  // Foreground red VG post
  const postMat = new StandardMaterial();
  postMat.diffuse_color.set(0.82, 0.12, 0.1, 1);
  postMat.roughness_factor = 0.48;
  const postMesh = new Mesh(new BoxGeometry(0.9, 1.8, 0.9), postMat);
  postMesh.position.set(1.2, 0.7, -3.5);
  postMesh.castShadow = true;
  postMesh.receiveShadow = true;
  scene.add(postMesh);

  // Far pine tree using M2 Octahedral Impostor behind the meadow
  const pineGeo = createSimplePineGeometry();
  const pineMat = new StandardMaterial();
  pineMat.diffuse_color.set(0.14, 0.40, 0.12, 1);
  pineMat.roughness_factor = 0.75;
  const pineMesh = new Mesh(pineGeo, pineMat);
  pineMesh.position.set(-1.5, 0.0, -42.0);
  pineMesh.castShadow = true;
  pineMesh.receiveShadow = true;
  scene.add(pineMesh);
  const pineImpostor = renderer.bakeOctahedralImpostor(pineMesh, { gridSize: 8, cellSize: 64 });
  pineMesh.impostor = pineImpostor;
  scene.impostorSwitchPixels = 200;

  const macroInstancesBefore = scene.instances.nodes.length;

  // Channel B procedural ground cover (V1: strictly isolated from Scene.instances)
  const surface = GroundCoverSurface.fromHeightfield({
    originX,
    originZ,
    sizeX,
    sizeZ,
    width: hfW,
    height: hfH,
    worldHeights,
    densityMap: { width: hfW, height: hfH, data: densityData },
    flatGroundColor: [0.18, 0.15, 0.09]
  });
  scene.setGroundCoverSurface(surface);

  const grassLayer = new GroundCoverLayer({
    name: "oracle-meadow",
    cellSize: 0.18,
    bladesPerCell: 2,
    maxDistance: 46,
    fadeStartDistance: 34,
    lodDistance: 14,
    bladeWidth: 0.065,
    bladeHeight: 0.52,
    heightRandomness: 0.4,
    clumpScale: 2.2,
    clumpStrength: 0.7,
    minSlopeCos: 0.65,
    minDensity: 0.1,
    subsurfaceWeight: 0.85,
    subsurfacePower: 8.0,
    subsurfaceThickness: 0.25,
    windStrength: 0.85,
    windFlutter: 0.5
  });
  scene.addGroundCoverLayer(grassLayer);

  const macroInstancesAfter = scene.instances.nodes.length;
  assert.equal(macroInstancesAfter, macroInstancesBefore, "V1 violation: ground cover modified Scene.instances");

  const camera = new PerspectiveCamera({ fovDegrees: 50, near: 0.15, far: 250, aspect: W / H });
  const view = renderer.createView({ scene, camera, target, fixedExposure: 1.6, temporal: false });

  const setCam = (px, py, pz, tx, ty, tz) => {
    camera.position.set(px, py, pz);
    camera.lookAt({ x: tx, y: ty, z: tz });
    camera.update();
  };

  const renderFrames = async (frames = 2) => {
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
    assert.ok(idTex && seedTex, "Identity and seed textures must exist");
    const idData = await readTextureRgba32Uint(renderer.device, idTex, W, H);
    const seedData = await readTextureRg32Uint(renderer.device, seedTex, W, H);
    return { pixels, idData, seedData };
  };

  try {
    // --- 1. Main rolling meadow + dirt path + cliff + VG post + far Impostor ---
    setCam(0.0, 2.2, 4.0, 0.0, 0.6, -12.0);
    const main = await renderFrames(3);
    const indirectMain = await readIndirectCounts(renderer.device, renderer._groundCoverPass.indirectArgsBuffer);
    const grassMain = lumaStatsOnSentinel(main.pixels, main.idData, W, H, GROUND_COVER_IDENTITY_SENTINEL);
    const impMain = lumaStatsOnSentinel(main.pixels, main.idData, W, H, IMPOSTOR_IDENTITY_SENTINEL);

    assert.ok(
      indirectMain.highCount > 500 && indirectMain.lowCount > 500,
      `Expected both high-LOD and low-LOD blades, got high=${indirectMain.highCount}, low=${indirectMain.lowCount}`
    );
    assert.ok(grassMain.count > 15000, `Expected >15,000 grass pixels, got ${grassMain.count}`);
    assert.ok(impMain.count > 20, `Expected visible distant impostor behind meadow, got ${impMain.count} px`);

    // Verify foreground VG red post occludes grass (zero grass sentinel leak on red post)
    let postVgPx = 0;
    let postGrassLeak = 0;
    for (let y = Math.floor(H * 0.40); y < Math.floor(H * 0.78); y++) {
      for (let x = Math.floor(W * 0.50); x < Math.floor(W * 0.70); x++) {
        const idx = y * W + x;
        const r = main.pixels[idx * 4];
        const g = main.pixels[idx * 4 + 1];
        const id0 = main.idData[idx * 4];
        if (r > g + 40) {
          if (id0 === GROUND_COVER_IDENTITY_SENTINEL) postGrassLeak++;
          else if (id0 > 0 && id0 !== 0xffffffff) postVgPx++;
        }
      }
    }
    assert.ok(postVgPx > 40, `Expected foreground VG post pixels > 40, got ${postVgPx}`);
    assert.equal(postGrassLeak, 0, `Grass leaked through foreground VG post (${postGrassLeak} px)`);

    // --- 2. Density=0 dirt path check ---
    setCam(-4.25, 3.8, 0.0, -4.25, 0.0, -1.5);
    const path = await renderFrames(2);
    const pathCenterGrass = lumaStatsOnSentinel(
      path.pixels, path.idData, W, H, GROUND_COVER_IDENTITY_SENTINEL,
      Math.floor(W * 0.44), Math.floor(H * 0.40), Math.floor(W * 0.56), Math.floor(H * 0.70)
    );
    const pathLeftGrass = lumaStatsOnSentinel(
      path.pixels, path.idData, W, H, GROUND_COVER_IDENTITY_SENTINEL,
      Math.floor(W * 0.05), Math.floor(H * 0.40), Math.floor(W * 0.22), Math.floor(H * 0.70)
    );
    assert.equal(pathCenterGrass.count, 0, `Density=0 path should have 0 grass pixels, got ${pathCenterGrass.count}`);
    assert.ok(pathLeftGrass.count > 200, `Lush area beside path should have >200 grass px, got ${pathLeftGrass.count}`);

    // --- 3. Steep >70 deg cliff slope culling ---
    setCam(4.0, 5.0, 0.0, 8.0, 4.5, 0.0);
    const cliff = await renderFrames(2);
    const cliffCenterGrass = lumaStatsOnSentinel(
      cliff.pixels, cliff.idData, W, H, GROUND_COVER_IDENTITY_SENTINEL,
      Math.floor(W * 0.42), Math.floor(H * 0.42), Math.floor(W * 0.58), Math.floor(H * 0.58)
    );
    assert.equal(cliffCenterGrass.count, 0, `Steep cliff should have 0 grass pixels, got ${cliffCenterGrass.count}`);

    // --- 4. Backlit Filament SSS gain (>= 1.35x vs subsurfaceWeight=0) ---
    setCam(0.0, 1.4, 3.0, 0.0, 0.3, -10.0);
    setSunDir([0.0, 0.25, -0.968], [6.5, 5.8, 4.8]);
    const backlit = await renderFrames(2);
    const backStats = lumaStatsOnSentinel(
      backlit.pixels, backlit.idData, W, H, GROUND_COVER_IDENTITY_SENTINEL,
      Math.floor(W * 0.25), Math.floor(H * 0.50), Math.floor(W * 0.75), Math.floor(H * 0.90)
    );
    const savedSss = grassLayer.subsurfaceWeight;
    grassLayer.subsurfaceWeight = 0.0;
    const noSss = await renderFrames(2);
    const noSssStats = lumaStatsOnSentinel(
      noSss.pixels, noSss.idData, W, H, GROUND_COVER_IDENTITY_SENTINEL,
      Math.floor(W * 0.25), Math.floor(H * 0.50), Math.floor(W * 0.75), Math.floor(H * 0.90)
    );
    grassLayer.subsurfaceWeight = savedSss;
    const backlitSssGain = backStats.meanLuma / Math.max(noSssStats.meanLuma, 1e-4);
    assert.ok(backlitSssGain >= 1.35, `Expected backlit Filament SSS gain >= 1.35x, got ${backlitSssGain.toFixed(3)}x`);

    // --- 5. Camera motion TemporalSeed precision (P95 <= 0.25 px) + Active Wind motion ---
    setSunDir([0.4, 0.55, -0.733]);
    scene.wind.speed = 0;
    scene.wind.gust = 0;
    scene.wind.timeSeconds = 0;
    setCam(0.0, 2.2, 4.0, 0.0, 0.6, -12.0);
    await renderFrames(2);
    const prevVp = Float32Array.from(camera.viewProjectionMatrix);

    // Pure lateral translation (+0.65m X, parallel view direction so prevDepth == currDepth for exact analytic check)
    setCam(0.65, 2.2, 4.0, 0.65, 0.6, -12.0);
    const moved = await renderFrames(1);
    const invView = new Float32Array(16);
    mat4Invert(invView, camera.viewMatrix);
    const invFx = 1 / camera.projectionMatrix[0];
    const invFy = 1 / camera.projectionMatrix[5];
    const motionErrs = [];
    for (let y = Math.floor(H * 0.52); y < H - 4; y += 2) {
      for (let x = 8; x < W - 8; x += 2) {
        const idx = y * W + x;
        if (moved.idData[idx * 4] !== GROUND_COVER_IDENTITY_SENTINEL) continue;
        const unpacked = unpackTemporalSeedCpu(moved.seedData[idx * 2], moved.seedData[idx * 2 + 1]);
        const dEye = unpacked.expectedDepth;
        if (!(dEye > 0.1)) continue;
        const u = (x + 0.5) / W;
        const v = (y + 0.5) / H;
        const ndcX = u * 2 - 1;
        const ndcY = 1 - v * 2;
        const [wx, wy, wz] = transformVec4(invView, ndcX * dEye * invFx, ndcY * dEye * invFy, -dEye, 1);
        const [pcx, pcy, , pcw] = transformVec4(prevVp, wx, wy, wz, 1);
        if (pcw <= 1e-4) continue;
        const prevU = (pcx / pcw) * 0.5 + 0.5;
        const prevV = 0.5 - (pcy / pcw) * 0.5;
        if (prevU <= 0.005 || prevU >= 0.995 || prevV <= 0.005 || prevV >= 0.995) continue;
        const expectedMxPx = (u - prevU) * W;
        const expectedMyPx = (v - prevV) * H;
        const actualMxPx = unpacked.motion[0] * W;
        const actualMyPx = unpacked.motion[1] * H;
        motionErrs.push(Math.hypot(actualMxPx - expectedMxPx, actualMyPx - expectedMyPx));
      }
    }
    motionErrs.sort((a, b) => a - b);
    assert.ok(motionErrs.length > 500, `Expected >500 grass motion samples, got ${motionErrs.length}`);
    const motionP95Px = motionErrs[Math.floor(motionErrs.length * 0.95)];
    if (motionP95Px > 0.25) {
      let dbg = "";
      for (let y = Math.floor(H * 0.65); y < H - 4 && dbg.length < 400; y += 8) {
        for (let x = 64; x < W - 64 && dbg.length < 400; x += 32) {
          const idx = y * W + x;
          if (moved.idData[idx * 4] !== GROUND_COVER_IDENTITY_SENTINEL) continue;
          const u0 = unpackTemporalSeedCpu(moved.seedData[idx * 2], moved.seedData[idx * 2 + 1]);
          const u = (x + 0.5) / W;
          const v = (y + 0.5) / H;
          const dEye = u0.expectedDepth;
          const [wx, wy, wz] = transformVec4(invView, (u * 2 - 1) * dEye * invFx, (1 - v * 2) * dEye * invFy, -dEye, 1);
          const [pcx, pcy, , pcw] = transformVec4(prevVp, wx, wy, wz, 1);
          const eMx = (u - ((pcx / pcw) * 0.5 + 0.5)) * W;
          const eMy = (v - (0.5 - (pcy / pcw) * 0.5)) * H;
          dbg += `(${x},${y}) d=${dEye.toFixed(2)} act=[${(u0.motion[0]*W).toFixed(2)},${(u0.motion[1]*H).toFixed(2)}] exp=[${eMx.toFixed(2)},${eMy.toFixed(2)}]; `;
        }
      }
      assert.fail(`Grass TemporalSeed motion P95 ${motionP95Px.toFixed(4)} px > 0.25 px | prevValid=${renderer.viewStates.get(view)?.seed?.previousValid} | ${dbg}`);
    }

    // Active wind on stationary camera must emit real non-zero wind motion vectors
    scene.wind.setDirection(1.0, 0.2);
    scene.wind.speed = 7.5;
    scene.wind.gust = 2.2;
    scene.wind.timeSeconds = 1.0;
    await renderFrames(2);
    scene.wind.timeSeconds = 1.08;
    const windy = await renderFrames(1);
    let windMotionSum = 0;
    let windMotionSamples = 0;
    for (let i = 0; i < W * H; i += 4) {
      if (windy.idData[i * 4] === GROUND_COVER_IDENTITY_SENTINEL) {
        const dec = unpackTemporalSeedCpu(windy.seedData[i * 2], windy.seedData[i * 2 + 1]);
        windMotionSum += Math.hypot(dec.motion[0] * W, dec.motion[1] * H);
        windMotionSamples++;
      }
    }
    const meanWindMotionPx = windMotionSamples > 0 ? windMotionSum / windMotionSamples : 0;
    assert.ok(
      meanWindMotionPx > 0.1 && meanWindMotionPx < 40.0,
      `Expected realistic wind motion vectors on stationary camera, got ${meanWindMotionPx.toFixed(3)} px`
    );

    images.push(
      { name: "m3-meadow-main", pngBase64: await encodePngBase64(main.pixels, W, H) },
      { name: "m3-meadow-backlit-sss", pngBase64: await encodePngBase64(backlit.pixels, W, H) },
      { name: "m3-meadow-path-mask", pngBase64: await encodePngBase64(path.pixels, W, H) },
      { name: "m3-meadow-wind", pngBase64: await encodePngBase64(windy.pixels, W, H) }
    );

    return {
      passed: true,
      v1MacroInstancesBefore: macroInstancesBefore,
      v1MacroInstancesAfter: macroInstancesAfter,
      indirectMain,
      grassMainPx: grassMain.count,
      impostorMainPx: impMain.count,
      postVgPx,
      postGrassLeak,
      pathCenterGrassPx: pathCenterGrass.count,
      pathLeftGrassPx: pathLeftGrass.count,
      cliffCenterGrassPx: cliffCenterGrass.count,
      backlitLuma: Number(backStats.meanLuma.toFixed(4)),
      noSssLuma: Number(noSssStats.meanLuma.toFixed(4)),
      backlitSssGain: Number(backlitSssGain.toFixed(3)),
      motionSamples: motionErrs.length,
      motionP95Px: Number(motionP95Px.toFixed(4)),
      meanWindMotionPx: Number(meanWindMotionPx.toFixed(3)),
      gpuErrorCount: errors.length,
      images
    };
  } finally {
    target.destroy();
    renderer.destroy();
  }
}
