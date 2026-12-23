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
import { DrawSide, TransparencyMode } from "../../.test-dist/material/enums.js";
import { Texture, TextureImage, DataType } from "../../.test-dist/texture/Texture.js";
import {
  IMPOSTOR_IDENTITY_SENTINEL,
  measureImpostorCellCoverageCpu,
  downsampleImpostorCellAlphaCpu,
  calibrateImpostorCellMipCpu
} from "../../.test-dist/shaders/foliage/octahedral_impostor.js";

/**
 * R1.08 Real-GPU Production Oracle (`r108-foliage-coverage`):
 * Verifies species×view×mip integral coverage & backlit transmission calibration,
 * unified main/VSM/self-shadow cutoff, and smooth LOD transitions on real WebGPU hardware:
 * - Part 1: GPU mip coverage calibration parity vs CPU reference on real BC7 atlas
 *   (single-leaf 1/0/0/0, sparse 1/0/0/0 twigs, lacy/dense crowns, and real baked AlphaTested tree).
 * - Part 2: Canopy receding across mip_lod [0.4 .. 3.25] straddling old mip_lod=2.5 pop,
 *   plus backlit Beer-Lambert transmission & occluded cave (vsm_vis == 0) negative control.
 * - Part 3: Main view & Impostor VSM shadow cutoff synchronization (cutoff 0.25 vs 0.45 vs 0.75,
 *   below retired 0.44/0.42 hardcoded floors) + Impostor VSM vs 3D VG VSM shadow comparison.
 */

function createLacyBroadleafGeometry(sourceTag, cardCount = 34, phaseEps = 0) {
  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];

  const pushQuad = (cx, cy, cz, rx, ry, rz, ux, uy, uz, hw, hh) => {
    const base = positions.length / 3;
    const nx = ry * uz - rz * uy;
    const ny = rz * ux - rx * uz;
    const nz = rx * uy - ry * ux;
    const nl = Math.hypot(nx, ny, nz) || 1;
    const nnx = nx / nl;
    const nny = ny / nl;
    const nnz = nz / nl;
    const corners = [
      [-hw, -hh, 0, 1],
      [hw, -hh, 1, 1],
      [hw, hh, 1, 0],
      [-hw, hh, 0, 0]
    ];
    for (const [sx, sy, u, v] of corners) {
      positions.push(cx + rx * sx + ux * sy, cy + ry * sx + uy * sy, cz + rz * sx + uz * sy);
      normals.push(nnx, nny, nnz);
      uvs.push(u, v);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  };

  // Crown foliage cards arranged on Fibonacci shells inside sphere centered at (0, 4.4, 0), radius ~2.6 m.
  // Keep every quad strictly AlphaTested foliage so alphaCutoff shifts the entire crown cleanly.
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < cardCount; i++) {
    const t = (i + 0.5) / cardCount;
    const yLocal = 1 - 2 * t;
    const ring = Math.sqrt(Math.max(0, 1 - yLocal * yLocal));
    const theta = golden * i + phaseEps;
    const shellR = 0.7 + 1.55 * (((i * 7) % 5) / 4);
    const cx = Math.cos(theta) * ring * shellR;
    const cy = 4.4 + yLocal * shellR * 0.92;
    const cz = Math.sin(theta) * ring * shellR;
    // Two crossed cards per cluster for full 360-deg + top-down foliage density
    const yaw = theta + (i & 1) * 0.6;
    const pitch = (yLocal * 0.55);
    const cp = Math.cos(pitch);
    const sp = Math.sin(pitch);
    const cyw = Math.cos(yaw);
    const syw = Math.sin(yaw);
    const rx = cyw;
    const ry = 0;
    const rz = -syw;
    const ux = syw * sp;
    const uy = cp;
    const uz = cyw * sp;
    const cardR = 1.05 + 0.25 * ((i % 3) / 2);
    pushQuad(cx, cy, cz, rx, ry, rz, ux, uy, uz, cardR, cardR);
    // Perpendicular cross card
    const r2x = syw * cp;
    const r2y = -sp;
    const r2z = cyw * cp;
    pushQuad(cx, cy, cz, r2x, r2y, r2z, ux, uy, uz, cardR * 0.92, cardR * 0.92);
  }

  const builder = new GeometryBuilder();
  builder.name = `R108LacyBroadleaf:${sourceTag}`;
  builder.index = Attribute.from(new Uint32Array(indices), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(positions), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(normals), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(new Float32Array(uvs), 2, GeometryAttribute.Uv0));
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: `r108-lacy-broadleaf:${sourceTag}` }));
}

function createLacyLeafTexture(softGradient = false) {
  const size = 64;
  const data = new Uint8Array(size * size * 4);
  // 7 overlapping leaf lobes inside [0,1]^2 with realistic gaps between lobes
  const lobes = [
    [0.5, 0.5, 0.2, 0.16],
    [0.28, 0.34, 0.17, 0.13],
    [0.72, 0.34, 0.17, 0.13],
    [0.26, 0.66, 0.18, 0.14],
    [0.74, 0.66, 0.18, 0.14],
    [0.5, 0.2, 0.16, 0.13],
    [0.5, 0.8, 0.16, 0.13]
  ];
  for (let y = 0; y < size; y++) {
    const v = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size;
      let best = 0;
      for (const [cx, cy, rx, ry] of lobes) {
        const d = Math.hypot((u - cx) / rx, (v - cy) / ry);
        if (d < 1.0) {
          const val = softGradient ? Math.pow(1.0 - d, 0.72) : d < 0.78 ? 1.0 : Math.max(0, (1.0 - d) / 0.22);
          if (val > best) best = val;
        }
      }
      const shade = 0.85 + 0.15 * Math.sin(u * 19.0 + v * 13.0);
      const i = (y * size + x) * 4;
      data[i] = Math.round(56 * shade);
      data[i + 1] = Math.round(148 * shade);
      data[i + 2] = Math.round(44 * shade);
      data[i + 3] = Math.max(0, Math.min(255, Math.round(best * 255)));
    }
  }
  const img = TextureImage.fromArrayBuffer(data, 4, DataType.Uint8, size, size, 1);
  img.color_space = 1; // sRGB
  const tex = Texture.from(img);
  tex.label = softGradient ? "r108-soft-lacy-leaf" : "r108-crisp-lacy-leaf";
  return tex;
}

function createLacyLeafMaterial(tex, alphaCutoff, translucencyWeight = 0.65) {
  const mat = new StandardMaterial();
  mat.texture_albedo = tex;
  mat.diffuse_color.set(1, 1, 1, 1);
  mat.roughness_factor = 0.76;
  mat.metallic_factor = 0.0;
  mat.draw_side = DrawSide.Double;
  mat.transparency_mode = TransparencyMode.AlphaTested;
  mat.alpha_cutoff = alphaCutoff;
  mat.translucency_color.set(0.42, 0.82, 0.16, 1);
  mat.translucency_weight = translucencyWeight;
  mat.subsurface_power = 8.0;
  mat.subsurface_thickness = 0.25;
  return mat;
}

async function readTextureRgba8(device, texture, width, height) {
  const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
  const staging = device.createBuffer({
    label: "R108 rgba8 readback",
    size: bytesPerRow * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    const encoder = device.createCommandEncoder({ label: "R108 rgba8 copy" });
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

async function readTextureR32Uint(device, texture, width, height) {
  const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
  const staging = device.createBuffer({
    label: "R108 r32uint readback",
    size: bytesPerRow * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    const encoder = device.createCommandEncoder({ label: "R108 r32uint copy" });
    encoder.copyTextureToBuffer({ texture }, { buffer: staging, bytesPerRow }, [width, height, 1]);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const raw = new Uint8Array(staging.getMappedRange());
    const out = new Uint32Array(width * height);
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    for (let y = 0; y < height; y++) {
      const rowOff = y * bytesPerRow;
      for (let x = 0; x < width; x++) {
        out[y * width + x] = view.getUint32(rowOff + x * 4, true);
      }
    }
    staging.unmap();
    return out;
  } finally {
    staging.destroy();
  }
}

/**
 * Hardware-decompresses and reads back alpha channel of `(layer, mip)` from the real production
 * `albedoAlpha` 2D-array texture (works for both `bc7-rgba-unorm` and `rgba8unorm`).
 */
async function readAtlasLayerMipAlpha(device, albedoAlphaTex, layer, mip) {
  const dim = Math.max(1, albedoAlphaTex.width >> mip);
  const shader = device.createShaderModule({
    label: "R108 readAtlasLayerMipAlpha",
    code: /* wgsl */ `
      struct Params { dim: u32, layer: u32, mip: u32, _pad: u32 }
      @group(0) @binding(0) var<uniform> params: Params;
      @group(0) @binding(1) var src_tex: texture_2d_array<f32>;
      @group(0) @binding(2) var<storage, read_write> out_a: array<f32>;
      @compute @workgroup_size(8, 8, 1)
      fn main(@builtin(global_invocation_id) gid: vec3u) {
        if (gid.x >= params.dim || gid.y >= params.dim) { return; }
        let a = textureLoad(src_tex, vec2i(i32(gid.x), i32(gid.y)), i32(params.layer), i32(params.mip)).a;
        out_a[gid.y * params.dim + gid.x] = a;
      }
    `
  });
  const pipeline = await device.createComputePipelineAsync({
    label: "R108 readAtlasLayerMipAlphaPipe",
    layout: "auto",
    compute: { module: shader, entryPoint: "main" }
  });
  const paramsBuf = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
  });
  const outBytes = dim * dim * 4;
  const outBuf = device.createBuffer({
    size: outBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
  });
  const readBuf = device.createBuffer({
    size: outBytes,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    device.queue.writeBuffer(paramsBuf, 0, new Uint32Array([dim, layer, mip, 0]));
    const view = albedoAlphaTex.createView({
      dimension: "2d-array",
      baseMipLevel: 0,
      mipLevelCount: albedoAlphaTex.mipLevelCount
    });
    const bg = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: paramsBuf } },
        { binding: 1, resource: view },
        { binding: 2, resource: { buffer: outBuf } }
      ]
    });
    const enc = device.createCommandEncoder({ label: "R108 readAtlasMip" });
    const pass = enc.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(Math.ceil(dim / 8), Math.ceil(dim / 8), 1);
    pass.end();
    enc.copyBufferToBuffer(outBuf, 0, readBuf, 0, outBytes);
    device.queue.submit([enc.finish()]);
    await readBuf.mapAsync(GPUMapMode.READ);
    const out = new Float32Array(readBuf.getMappedRange().slice(0));
    readBuf.unmap();
    return { dim, alpha: out };
  } finally {
    paramsBuf.destroy();
    outBuf.destroy();
    readBuf.destroy();
  }
}

function extractCellAlpha(atlasAlpha, atlasDim, gx, gy, cellDim) {
  const out = new Float32Array(cellDim * cellDim);
  const ox = gx * cellDim;
  const oy = gy * cellDim;
  for (let y = 0; y < cellDim; y++) {
    for (let x = 0; x < cellDim; x++) {
      out[y * cellDim + x] = atlasAlpha[(oy + y) * atlasDim + (ox + x)];
    }
  }
  return out;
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

function stitchRow(tiles, w, h) {
  const W = tiles.length * w;
  const out = new Uint8Array(W * h * 4);
  for (let i = 0; i < tiles.length; i++) {
    const t = tiles[i];
    for (let y = 0; y < h; y++) {
      out.set(t.subarray(y * w * 4, (y + 1) * w * 4), (y * W + i * w) * 4);
    }
  }
  return { pixels: out, width: W, height: h };
}

function buildDiffHeatmap(a, b, w, h, gain = 5) {
  const out = new Uint8Array(w * h * 4);
  let sumAbs = 0;
  let maxAbs = 0;
  let over4 = 0;
  for (let i = 0; i < w * h; i++) {
    const dr = Math.abs(a[i * 4] - b[i * 4]);
    const dg = Math.abs(a[i * 4 + 1] - b[i * 4 + 1]);
    const db = Math.abs(a[i * 4 + 2] - b[i * 4 + 2]);
    const m = Math.max(dr, dg, db);
    sumAbs += (dr + dg + db) / 3;
    if (m > maxAbs) maxAbs = m;
    if (m > 4) over4++;
    const v = Math.min(255, m * gain);
    out[i * 4] = v;
    out[i * 4 + 1] = Math.min(255, Math.max(0, v * 2 - 255));
    out[i * 4 + 2] = Math.min(255, Math.round(v * 0.25));
    out[i * 4 + 3] = 255;
  }
  return {
    pixels: out,
    meanAbsRgb: sumAbs / (w * h),
    maxAbsRgb: maxAbs,
    diffPixelsOver4: over4
  };
}

function zoomCrop4x(src, srcW, srcH, cx, cy, cropW, cropH) {
  const outW = cropW * 4;
  const outH = cropH * 4;
  const out = new Uint8Array(outW * outH * 4);
  const x0 = Math.max(0, Math.min(srcW - cropW, Math.round(cx - cropW / 2)));
  const y0 = Math.max(0, Math.min(srcH - cropH, Math.round(cy - cropH / 2)));
  for (let y = 0; y < outH; y++) {
    const sy = y0 + (y >> 2);
    for (let x = 0; x < outW; x++) {
      const sx = x0 + (x >> 2);
      const si = (sy * srcW + sx) * 4;
      const di = (y * outW + x) * 4;
      out[di] = src[si];
      out[di + 1] = src[si + 1];
      out[di + 2] = src[si + 2];
      out[di + 3] = 255;
    }
  }
  return { pixels: out, width: outW, height: outH };
}

function measureImpostorStats(pixels, idData, width, height, x0 = 0, x1 = width) {
  let count = 0;
  let sumLuma = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  const lumas = [];
  for (let y = 0; y < height; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = y * width + x;
      if (idData[idx] === IMPOSTOR_IDENTITY_SENTINEL) {
        const r = pixels[idx * 4] / 255;
        const g = pixels[idx * 4 + 1] / 255;
        const b = pixels[idx * 4 + 2] / 255;
        const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        sumR += r;
        sumG += g;
        sumB += b;
        sumLuma += l;
        lumas.push(l);
        count++;
      }
    }
  }
  lumas.sort((a, b) => a - b);
  return {
    count,
    meanLuma: count > 0 ? sumLuma / count : 0,
    p95Luma: count > 0 ? lumas[Math.min(count - 1, Math.floor(count * 0.95))] : 0,
    p99Luma: count > 0 ? lumas[Math.min(count - 1, Math.floor(count * 0.99))] : 0,
    meanRgb: count > 0 ? [sumR / count, sumG / count, sumB / count] : [0, 0, 0]
  };
}

function measureGroundShadowPixels(pixels, idData, width, height, x0, x1, y0, y1, litThresholdLuma) {
  let groundPx = 0;
  let shadowPx = 0;
  let minLuma = 1;
  let sumLuma = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = y * width + x;
      const id = idData[idx];
      if (id !== 0xffffffff && id !== IMPOSTOR_IDENTITY_SENTINEL && id > 0) {
        const r = pixels[idx * 4] / 255;
        const g = pixels[idx * 4 + 1] / 255;
        const b = pixels[idx * 4 + 2] / 255;
        const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        groundPx++;
        sumLuma += l;
        if (l < minLuma) minLuma = l;
        if (l < litThresholdLuma) shadowPx++;
      }
    }
  }
  return { groundPx, shadowPx, minLuma, meanLuma: groundPx > 0 ? sumLuma / groundPx : 0 };
}

export async function runR108FoliageCoverageGpu() {
  const W = 256;
  const H = 256;
  const gpuErrors = [];
  const images = [];

  const createSceneRenderer = async (width, height, opts = {}) => {
    const renderer = new Renderer({
      autoExposure: false,
      fixedExposure: opts.fixedExposure ?? 1.8,
      enableVsm: opts.enableVsm ?? true,
      vsm: opts.vsm,
      enablePhysicalEnvironment: true,
      ambientOcclusion: { enabled: false },
      screenSpaceReflections: { enabled: false },
      globalIllumination: { enabled: false }
    });
    const context = new OffscreenCanvas(width, height).getContext("webgpu");
    await renderer.initialize({ context });
    renderer.device.addEventListener("uncapturederror", (e) => gpuErrors.push(`R108: ${e.error.message}`));
    renderer.resize(width, height);
    renderer.fsr3_enabled = false;
    renderer.bloom_enabled = false;
    renderer.temporal_jitter_enabled = false;
    const target = renderer.device.createTexture({
      label: "R108 oracle target",
      size: [width, height],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });
    return { renderer, target };
  };

  // =========================================================================
  // PART 1: GPU Mip Coverage Calibration Parity on Real Production BC7 Atlas
  // =========================================================================
  let part1;
  {
    const { renderer, target } = await createSceneRenderer(W, H, { enableVsm: false });
    try {
      const gridSize = 4;
      const cellSize = 64;
      const atlasSize = gridSize * cellSize;
      const albedoMip0 = new Uint8Array(atlasSize * atlasSize * 4);
      const normalMip0 = new Uint8Array(atlasSize * atlasSize * 4);
      const ormMip0 = new Uint8Array(atlasSize * atlasSize * 4);
      for (let i = 0; i < atlasSize * atlasSize; i++) {
        albedoMip0[i * 4] = 68;
        albedoMip0[i * 4 + 1] = 152;
        albedoMip0[i * 4 + 2] = 48;
        albedoMip0[i * 4 + 3] = 0;
        normalMip0[i * 4] = 128;
        normalMip0[i * 4 + 1] = 255;
        normalMip0[i * 4 + 2] = 128;
        normalMip0[i * 4 + 3] = 128;
        ormMip0[i * 4] = 255;
        ormMip0[i * 4 + 1] = 196;
        ormMip0[i * 4 + 2] = 0;
        ormMip0[i * 4 + 3] = 128;
      }
      const setCellAlpha = (gx, gy, fn) => {
        for (let y = 0; y < cellSize; y++) {
          for (let x = 0; x < cellSize; x++) {
            const a = Math.max(0, Math.min(255, Math.round(fn(x, y) * 255)));
            const idx = ((gy * cellSize + y) * atlasSize + (gx * cellSize + x)) * 4;
            albedoMip0[idx + 3] = a;
          }
        }
      };

      // Cell (0,0): isolated 1/0/0/0 single-leaf blocks (4 isolated pixels in 64x64)
      const singleLeaves = new Set(["12,12", "28,20", "44,36", "20,48"]);
      setCellAlpha(0, 0, (x, y) => (singleLeaves.has(`${x},${y}`) ? 1 : 0));

      // Cell (1,0): sparse 1/0/0/0 twigs inside crown disk (mip 1 & mip 2 survival)
      setCellAlpha(1, 0, (x, y) => {
        const bx = x >> 1;
        const by = y >> 1;
        const dx = bx - 16;
        const dy = by - 16;
        if (dx * dx + dy * dy > 11 * 11) return 0;
        if ((bx & 1) !== 0 || (by & 1) !== 0) return 0;
        const lx = x & 1;
        const ly = y & 1;
        if (lx === 0 && ly === 0) return 1;
        if (lx === 1 && ly === 0 && (bx + by) % 6 === 0) return 1;
        return 0;
      });

      // Cell (2,0): lacy birch crown (density 0.48)
      const makeCrown = (density, seed) => (x, y) => {
        const dx = x + 0.5 - cellSize * 0.5;
        const dy = y + 0.5 - cellSize * 0.5;
        const r = Math.hypot(dx, dy) / (cellSize * 0.42);
        if (r > 1.0) return 0;
        const h = Math.sin(x * 12.9898 + y * 78.233 + seed * 37.719) * 43758.5453;
        const n = h - Math.floor(h);
        const edge = 1.0 - Math.max(0, (r - 0.65) / 0.35);
        return n < density * (0.45 + 0.55 * edge) ? 1 : 0;
      };
      setCellAlpha(2, 0, makeCrown(0.48, 1));
      // Cell (3,0): dense pine crown (density 0.85)
      setCellAlpha(3, 0, makeCrown(0.85, 3));

      const cutoff = 0.45;
      const [prebakedHandle] = renderer.uploadPrebakedOctahedralImpostors({
        gridSize,
        cellSize,
        layers: [
          {
            center: [0, 4, 0],
            radius: 3.0,
            alphaCutoff: cutoff,
            subsurfaceColor: [0.4, 0.8, 0.2],
            subsurfaceWeight: 0.5,
            subsurfacePower: 8.0,
            subsurfaceThickness: 0.3,
            depthScale: 1.0,
            albedoAlphaMip0: albedoMip0,
            normalDepthMip0: normalMip0,
            ormSssMip0: ormMip0
          }
        ]
      });
      await renderer.device.queue.onSubmittedWorkDone();
      assert.deepEqual(gpuErrors, [], `Part 1A prebaked upload GPU errors: ${gpuErrors.join("; ")}`);

      const backing = renderer._graphics.impostorAtlas.getBackingTextures();
      assert.ok(backing, "Impostor atlas backing textures must exist");
      const atlasFormat = backing.albedoAlpha.format;

      const gpuMips = [];
      for (let mip = 0; mip <= 3; mip++) {
        gpuMips.push(await readAtlasLayerMipAlpha(renderer.device, backing.albedoAlpha, prebakedHandle.layerIndex, mip));
      }

      const syntheticCells = [
        { name: "single-leaf-1000", gx: 0, gy: 0, checkMips: [1], tol: 0.015 },
        { name: "sparse-twig-1000", gx: 1, gy: 0, checkMips: [1, 2], tol: 0.03 },
        { name: "lacy-birch-crown", gx: 2, gy: 0, checkMips: [1, 2, 3], tol: 0.045 },
        { name: "dense-pine-crown", gx: 3, gy: 0, checkMips: [1, 2, 3], tol: 0.045 }
      ];
      const syntheticReport = {};
      for (const spec of syntheticCells) {
        const mip0Cell = extractCellAlpha(gpuMips[0].alpha, gpuMips[0].dim, spec.gx, spec.gy, cellSize);
        const targetCov = measureImpostorCellCoverageCpu(mip0Cell, cellSize, cutoff);
        assert.ok(targetCov > 0, `${spec.name}: mip0 target must be > 0`);
        let cpuRaw = mip0Cell;
        let dim = cellSize;
        const mipMetrics = [];
        for (let mip = 1; mip <= 3; mip++) {
          cpuRaw = downsampleImpostorCellAlphaCpu(cpuRaw, dim);
          dim >>= 1;
          const cpuCal = calibrateImpostorCellMipCpu(cpuRaw, dim, targetCov, cutoff);
          const gpuCell = extractCellAlpha(gpuMips[mip].alpha, gpuMips[mip].dim, spec.gx, spec.gy, dim);
          const gpuCov = measureImpostorCellCoverageCpu(gpuCell, dim, cutoff);
          mipMetrics.push({
            mip,
            targetCov: Number(targetCov.toFixed(5)),
            rawCov: Number(cpuCal.beforeCoverage.toFixed(5)),
            cpuCalCov: Number(cpuCal.afterCoverage.toFixed(5)),
            gpuCalCov: Number(gpuCov.toFixed(5)),
            gpuErr: Number(Math.abs(gpuCov - targetCov).toFixed(5)),
            gpuVsCpuDiff: Number(Math.abs(gpuCov - cpuCal.afterCoverage).toFixed(5))
          });
          if (spec.checkMips.includes(mip)) {
            assert.ok(gpuCov > 0, `${spec.name} mip ${mip}: GPU calibrated coverage collapsed to 0`);
            assert.ok(
              Math.abs(gpuCov - targetCov) <= spec.tol,
              `${spec.name} mip ${mip}: gpuCov=${gpuCov.toFixed(4)} vs target=${targetCov.toFixed(4)} (tol=${spec.tol})`
            );
            assert.ok(
              Math.abs(gpuCov - cpuCal.afterCoverage) <= 0.03,
              `${spec.name} mip ${mip}: gpuCov=${gpuCov.toFixed(4)} drifted from cpuCal=${cpuCal.afterCoverage.toFixed(4)}`
            );
          }
        }
        syntheticReport[spec.name] = mipMetrics;
      }
      part1 = { prebakedAtlasFormat: atlasFormat, syntheticReport };
    } finally {
      target.destroy();
      renderer.destroy();
    }

    // Part 1B: Bake real AlphaTested lacy broadleaf tree via bakeOctahedralImpostor on its own Renderer
    // (exercises the runtime RGBA8 bake + GPU coverage calibration path independently of BC7 prebaked upload).
    const { renderer: bakeRenderer, target: bakeTarget } = await createSceneRenderer(W, H, { enableVsm: false });
    try {
      const gridSize = 4;
      const cellSize = 64;
      const lacyTex = createLacyLeafTexture(false);
      const lacyMat = createLacyLeafMaterial(lacyTex, 0.35, 0.65);
      const lacyGeo = createLacyBroadleafGeometry("part1b-bake", 36);
      const lacyTree = new Mesh(lacyGeo, lacyMat);
      const bakedHandle = bakeRenderer.bakeOctahedralImpostor(lacyTree, {
        gridSize,
        cellSize,
        alphaCutoff: 0.35
      });
      await bakeRenderer.device.queue.onSubmittedWorkDone();
      assert.deepEqual(gpuErrors, [], `Part 1B bake GPU errors: ${gpuErrors.join("; ")}`);

      const bakeBacking = bakeRenderer._graphics.impostorAtlas.getBackingTextures();
      assert.ok(bakeBacking, "Baked impostor atlas backing textures must exist");
      const bakedMips = [];
      for (let mip = 0; mip <= 3; mip++) {
        bakedMips.push(await readAtlasLayerMipAlpha(bakeRenderer.device, bakeBacking.albedoAlpha, bakedHandle.layerIndex, mip));
      }

      const bakedMipSummary = [];
      for (let mip = 1; mip <= 3; mip++) {
        let occupiedCells = 0;
        let collapsedCells = 0;
        let sumCalErr = 0;
        let sumRawErr = 0;
        let maxCalErr = 0;
        const mDim = cellSize >> mip;
        for (let gy = 0; gy < gridSize; gy++) {
          for (let gx = 0; gx < gridSize; gx++) {
            const c0 = extractCellAlpha(bakedMips[0].alpha, bakedMips[0].dim, gx, gy, cellSize);
            const tCov = measureImpostorCellCoverageCpu(c0, cellSize, 0.35);
            if (tCov < 0.05) continue;
            occupiedCells++;
            let raw = c0;
            let rd = cellSize;
            for (let k = 0; k < mip; k++) {
              raw = downsampleImpostorCellAlphaCpu(raw, rd);
              rd >>= 1;
            }
            const rawCov = measureImpostorCellCoverageCpu(raw, mDim, 0.35);
            const gpuCell = extractCellAlpha(bakedMips[mip].alpha, bakedMips[mip].dim, gx, gy, mDim);
            const gpuCov = measureImpostorCellCoverageCpu(gpuCell, mDim, 0.35);
            if (gpuCov <= 0) collapsedCells++;
            const calErr = Math.abs(gpuCov - tCov);
            const rawErr = Math.abs(rawCov - tCov);
            sumCalErr += calErr;
            sumRawErr += rawErr;
            if (calErr > maxCalErr) maxCalErr = calErr;
          }
        }
        assert.ok(occupiedCells >= 12, `Expected >= 12 occupied cells, got ${occupiedCells}`);
        assert.equal(collapsedCells, 0, `Baked tree mip ${mip} had ${collapsedCells} collapsed cells`);
        const meanCalErr = sumCalErr / occupiedCells;
        const meanRawErr = sumRawErr / occupiedCells;
        const tol = mip === 1 ? 0.03 : mip === 2 ? 0.045 : 0.07;
        assert.ok(
          meanCalErr <= tol,
          `Baked tree mip ${mip} meanCalErr=${meanCalErr.toFixed(4)} > tol=${tol} (meanRawErr=${meanRawErr.toFixed(4)})`
        );
        assert.ok(
          meanCalErr <= meanRawErr + 0.01,
          `Baked tree mip ${mip} calibration did not improve over raw downsample: cal=${meanCalErr.toFixed(4)} raw=${meanRawErr.toFixed(4)}`
        );
        bakedMipSummary.push({
          mip,
          occupiedCells,
          collapsedCells,
          meanCalErr: Number(meanCalErr.toFixed(5)),
          maxCalErr: Number(maxCalErr.toFixed(5)),
          meanRawErr: Number(meanRawErr.toFixed(5))
        });
      }

      part1 = { ...part1, bakedAtlasFormat: bakeBacking.albedoAlpha.format, bakedMipSummary };
    } finally {
      bakeTarget.destroy();
      bakeRenderer.destroy();
    }
  }

  // =========================================================================
  // PART 2: Canopy Receding Across mip_lod [0.4 .. 3.25] + Backlit & Cave Control
  // =========================================================================
  let part2;
  {
    const scene = new Scene();
    scene.physical_environment.setSource("physical");
    scene.physical_environment.setSolarEnabled(true);
    const setSun = (dir, color = [4.5, 4.3, 4.0]) => {
      const len = Math.hypot(dir[0], dir[1], dir[2]) || 1;
      scene.physical_environment.setSun([dir[0] / len, dir[1] / len, dir[2] / len], color);
    };
    setSun([0.32, 0.54, 0.78]);

    const lacyTex = createLacyLeafTexture(false);
    const lacyMat = createLacyLeafMaterial(lacyTex, 0.35, 0.65);
    const lacyGeo = createLacyBroadleafGeometry("part2-receding", 38);
    const tree = new Mesh(lacyGeo, lacyMat);
    tree.position.set(0, 0, 0);
    scene.add(tree);

    // Distinct low-translucency foliage control (keeps is_foliage=true, distinct vertex hash so each
    // prototype receives its own geometry_record_index -> impostorLayerIndex mapping).
    const lowSssMat = createLacyLeafMaterial(lacyTex, 0.35, 0.05);
    const lowSssGeo = createLacyBroadleafGeometry("part2-low-sss", 38, 0.001);
    const treeLow = new Mesh(lowSssGeo, lowSssMat);
    treeLow.position.set(0, -300, 0);
    scene.add(treeLow);

    // Optional opaque cave/wall blocker parked far underground until occluded backlit negative control.
    const wallMat = new StandardMaterial();
    wallMat.diffuse_color.set(0.35, 0.35, 0.35, 1);
    wallMat.roughness_factor = 0.9;
    const wall = new Mesh(new BoxGeometry(44, 36, 1.5), wallMat);
    wall.position.set(0, -300, -18);
    scene.add(wall);

    const { renderer, target } = await createSceneRenderer(W, H, { enableVsm: true });
    const camera = new PerspectiveCamera({ fovDegrees: 42, near: 0.2, far: 1000, aspect: 1 });
    const view = renderer.createView({ scene, camera, target, fixedExposure: 1.8, temporal: false });

    const renderShot = async (frames = 4) => {
      await renderer.prepare(scene);
      const goal = renderer.frame_count + frames;
      while (renderer.frame_count < goal) {
        renderer.render(view);
        await new Promise((r) => setTimeout(r, 8));
      }
      await renderer.device.queue.onSubmittedWorkDone();
      assert.deepEqual(gpuErrors, [], `Part 2 GPU errors: ${gpuErrors.join("; ")}`);
      const pixels = await readTextureRgba8(renderer.device, target, W, H);
      const idTex = renderer.viewStates.get(view)?.seed?.oracleIdentityTexture();
      assert.ok(idTex, "Identity texture must exist");
      const idData = await readTextureR32Uint(renderer.device, idTex, W, H);
      return { pixels, idData };
    };

    try {
      const handle = renderer.bakeOctahedralImpostor(tree, {
        gridSize: 8,
        cellSize: 128,
        alphaCutoff: 0.35
      });
      const lowSssHandle = renderer.bakeOctahedralImpostor(treeLow, {
        gridSize: 8,
        cellSize: 128,
        alphaCutoff: 0.35
      });
      tree.impostor = handle;
      treeLow.impostor = lowSssHandle;
      scene.impostorSwitchPixels = 2000;

      const tanHalfFov = Math.tan((42 * Math.PI) / 360);
      const cy = handle.center[1];
      const radius = handle.radius;
      const targetMips = [0.4, 1.2, 2.0, 2.35, 2.65, 3.25];
      const recedingMetrics = [];
      const recedingTiles = [];
      for (const targetMip of targetMips) {
        const projPx = 128 / Math.pow(2, targetMip);
        const dist = (H * radius) / (tanHalfFov * projPx);
        camera.position.set(0, cy + dist * 0.12, dist);
        camera.lookAt({ x: 0, y: cy, z: 0 });
        camera.update();
        const shot = await renderShot(4);
        const stats = measureImpostorStats(shot.pixels, shot.idData, W, H);
        const discArea = Math.PI * Math.pow(projPx * 0.5, 2);
        const coverageRatio = stats.count / Math.max(discArea, 1);
        recedingMetrics.push({
          targetMip,
          distM: Number(dist.toFixed(2)),
          projPx: Number(projPx.toFixed(2)),
          impostorPx: stats.count,
          coverageRatio: Number(coverageRatio.toFixed(4)),
          meanLuma: Number(stats.meanLuma.toFixed(4)),
          p99Luma: Number(stats.p99Luma.toFixed(4))
        });
        recedingTiles.push(shot.pixels);
      }

      const covs = recedingMetrics.map((m) => m.coverageRatio);
      const minCov = Math.min(...covs);
      const maxCov = Math.max(...covs);
      assert.ok(recedingMetrics[5].impostorPx >= 40, `Far mip=3.25 collapsed to ${recedingMetrics[5].impostorPx} px`);
      assert.ok(
        minCov / Math.max(maxCov, 1e-6) >= 0.55,
        `Canopy coverage ratio drifted across receding mips: min=${minCov.toFixed(4)} max=${maxCov.toFixed(4)} (${JSON.stringify(recedingMetrics)})`
      );
      // Smoothness across retired mip_lod=2.5 pop boundary (idx 3 = 2.35 -> idx 4 = 2.65)
      const popDeltaRel =
        Math.abs(recedingMetrics[4].meanLuma - recedingMetrics[3].meanLuma) /
        Math.max(recedingMetrics[3].meanLuma, 1e-4);
      assert.ok(
        popDeltaRel <= 0.18,
        `LOD pop across mip_lod=2.5: mip2.35=${recedingMetrics[3].meanLuma} -> mip2.65=${recedingMetrics[4].meanLuma} (rel=${popDeltaRel.toFixed(3)})`
      );
      // No darkening with distance ("越远越黑") & no white flash ("闪白")
      assert.ok(
        recedingMetrics[5].meanLuma >= recedingMetrics[0].meanLuma * 0.65,
        `Distant canopy darkened: near=${recedingMetrics[0].meanLuma} far=${recedingMetrics[5].meanLuma}`
      );
      for (const m of recedingMetrics) {
        assert.ok(m.p99Luma <= 0.94, `White flash detected at mip=${m.targetMip}: p99Luma=${m.p99Luma}`);
      }

      // Backlit vs Frontlit vs Occluded Cave (vsm_vis == 0) with high (left, trans=0.65) vs low (right, trans=0.05) side-by-side in the same frame!
      tree.position.set(-4.6, 0, 0);
      treeLow.position.set(4.6, 0, 0);
      const projMid = 128 / Math.pow(2, 1.5);
      const distMid = (H * radius) / (tanHalfFov * projMid);
      camera.position.set(0, cy + distMid * 0.08, distMid);
      camera.lookAt({ x: 0, y: cy, z: 0 });
      camera.update();

      // 1) Frontlit
      setSun([0.22, 0.45, 0.86]);
      wall.position.set(0, -300, -18);
      const frontShot = await renderShot(5);
      const frontHigh = measureImpostorStats(frontShot.pixels, frontShot.idData, W, H, 0, W >> 1);
      const frontLow = measureImpostorStats(frontShot.pixels, frontShot.idData, W, H, W >> 1, W);

      // 2) Backlit unoccluded (same frame: left=trans 0.65, right=trans 0.05)
      setSun([0.05, 0.32, -0.94]);
      wall.position.set(0, -300, -18);
      const backlitShot = await renderShot(6);
      const backlitHigh = measureImpostorStats(backlitShot.pixels, backlitShot.idData, W, H, 0, W >> 1);
      const backlitLow = measureImpostorStats(backlitShot.pixels, backlitShot.idData, W, H, W >> 1, W);

      // 2B) 3D VG backlit T2 reference (exact same camera, sun, trees, materials, impostorSwitchPixels=0)
      scene.impostorSwitchPixels = 0;
      const vgBacklitShot = await renderShot(5);
      const measureVgStats = (pixels, idData, x0, x1) => {
        let count = 0;
        let sumL = 0;
        const ls = [];
        for (let y = 0; y < H; y++) {
          for (let x = x0; x < x1; x++) {
            const idx = y * W + x;
            const id = idData[idx];
            if (id !== 0xffffffff && id !== IMPOSTOR_IDENTITY_SENTINEL && id > 0) {
              const l = (0.2126 * pixels[idx * 4] + 0.7152 * pixels[idx * 4 + 1] + 0.0722 * pixels[idx * 4 + 2]) / 255;
              sumL += l;
              ls.push(l);
              count++;
            }
          }
        }
        ls.sort((a, b) => a - b);
        return { count, meanLuma: count > 0 ? sumL / count : 0, p95Luma: count > 0 ? ls[Math.floor(count * 0.95)] : 0 };
      };
      const vgBacklitHigh = measureVgStats(vgBacklitShot.pixels, vgBacklitShot.idData, 0, W >> 1);
      const vgBacklitLow = measureVgStats(vgBacklitShot.pixels, vgBacklitShot.idData, W >> 1, W);
      scene.impostorSwitchPixels = 2000;

      // 3) Backlit occluded cave negative control (opaque wall behind both trees -> entry_vis == 0)
      wall.position.set(0, 10, -18);
      const occludedShot = await renderShot(6);
      const occludedHigh = measureImpostorStats(occludedShot.pixels, occludedShot.idData, W, H, 0, W >> 1);
      const occludedLow = measureImpostorStats(occludedShot.pixels, occludedShot.idData, W, H, W >> 1, W);

      const recStrip = stitchRow(recedingTiles, W, H);
      images.push({
        name: "r108-receding-strip.png",
        width: recStrip.width,
        height: recStrip.height,
        pngBase64: await encodePngBase64(recStrip.pixels, recStrip.width, recStrip.height)
      });
      const backlitStrip = stitchRow([frontShot.pixels, backlitShot.pixels, vgBacklitShot.pixels, occludedShot.pixels], W, H);
      images.push({
        name: "r108-backlit-strip.png",
        width: backlitStrip.width,
        height: backlitStrip.height,
        pngBase64: await encodePngBase64(backlitStrip.pixels, backlitStrip.width, backlitStrip.height)
      });
      // 4x crop comparing mip=2.35 vs mip=2.65 straddling old pop boundary
      const c235 = zoomCrop4x(recedingTiles[3], W, H, W / 2, H / 2, 48, 48);
      const c265 = zoomCrop4x(recedingTiles[4], W, H, W / 2, H / 2, 48, 48);
      const popCrop = stitchRow([c235.pixels, c265.pixels], c235.width, c235.height);
      images.push({
        name: "r108-mip25-boundary-crop4x.png",
        width: popCrop.width,
        height: popCrop.height,
        pngBase64: await encodePngBase64(popCrop.pixels, popCrop.width, popCrop.height)
      });

      assert.ok(
        backlitHigh.meanLuma > occludedHigh.meanLuma * 1.15,
        `Backlit canopy must exceed occluded cave (entry_vis==0): high=${JSON.stringify(backlitHigh)} occluded=${JSON.stringify(occludedHigh)} vgHigh=${JSON.stringify(vgBacklitHigh)} vgLow=${JSON.stringify(vgBacklitLow)}`
      );
      assert.ok(
        backlitHigh.meanLuma > backlitLow.meanLuma * 1.05,
        `Backlit canopy (trans=0.65) must exceed low-translucency foliage (trans=0.05) in same frame: high=${JSON.stringify(backlitHigh)} low=${JSON.stringify(backlitLow)} vgHigh=${JSON.stringify(vgBacklitHigh)} vgLow=${JSON.stringify(vgBacklitLow)}`
      );
      assert.ok(backlitHigh.p99Luma <= 0.94, `Backlit white flash: p99=${backlitHigh.p99Luma}`);

      part2 = {
        recedingMetrics,
        popDeltaRel: Number(popDeltaRel.toFixed(4)),
        frontlitHigh: { count: frontHigh.count, meanLuma: Number(frontHigh.meanLuma.toFixed(4)) },
        frontlitLow: { count: frontLow.count, meanLuma: Number(frontLow.meanLuma.toFixed(4)) },
        backlitHigh: { count: backlitHigh.count, meanLuma: Number(backlitHigh.meanLuma.toFixed(4)), p99: Number(backlitHigh.p99Luma.toFixed(4)) },
        backlitLow: { count: backlitLow.count, meanLuma: Number(backlitLow.meanLuma.toFixed(4)) },
        vgBacklitHigh: { count: vgBacklitHigh.count, meanLuma: Number(vgBacklitHigh.meanLuma.toFixed(4)), p95: Number(vgBacklitHigh.p95Luma.toFixed(4)) },
        vgBacklitLow: { count: vgBacklitLow.count, meanLuma: Number(vgBacklitLow.meanLuma.toFixed(4)), p95: Number(vgBacklitLow.p95Luma.toFixed(4)) },
        occludedHigh: { count: occludedHigh.count, meanLuma: Number(occludedHigh.meanLuma.toFixed(4)) },
        occludedLow: { count: occludedLow.count, meanLuma: Number(occludedLow.meanLuma.toFixed(4)) }
      };
    } finally {
      target.destroy();
      renderer.destroy();
    }
  }

  // =========================================================================
  // PART 3: Main View & Impostor VSM Shadow Cutoff Synchronization (0.25 / 0.45 / 0.75)
  // =========================================================================
  let part3;
  {
    const W3 = 384;
    const H3 = 256;
    const scene = new Scene();
    scene.physical_environment.setSource("physical");
    scene.physical_environment.setSolarEnabled(true);
    // Sun behind trees so all 3 shadows fall cleanly forward (+Z) onto unoccluded foreground ground,
    // strictly symmetric across left/center/right thirds with zero self-occlusion by tree crowns.
    const sDir = [0.0, 0.58, -0.81];
    const sLen = Math.hypot(...sDir);
    scene.physical_environment.setSun([sDir[0] / sLen, sDir[1] / sLen, sDir[2] / sLen], [4.5, 4.3, 4.0]);

    const groundMat = new StandardMaterial();
    groundMat.diffuse_color.set(0.72, 0.72, 0.70, 1);
    groundMat.roughness_factor = 0.92;
    const ground = new Mesh(new BoxGeometry(120, 0.4, 120), groundMat);
    ground.position.set(0, -0.2, 0);
    scene.add(ground);

    const softTex = createLacyLeafTexture(true);
    const cutoffs = [0.25, 0.45, 0.65];
    const xPositions = [-8.5, 0, 8.5];
    const zPositions = [1.05, 0, 1.05];
    const trees = [];
    for (let i = 0; i < 3; i++) {
      // Sub-millimeter phaseEps gives each species prototype a unique geometry content hash
      // so WebCook does not collapse all 3 cutoffs onto a single geometry_record_index -> impostorLayer.
      const geo = createLacyBroadleafGeometry(`part3-c${cutoffs[i]}`, 32, (i + 1) * 0.001);
      const mat = createLacyLeafMaterial(softTex, cutoffs[i], 0.5);
      const mesh = new Mesh(geo, mat);
      mesh.position.set(xPositions[i], 0, zPositions[i]);
      scene.add(mesh);
      trees.push(mesh);
    }

    const { renderer, target } = await createSceneRenderer(W3, H3, {
      enableVsm: true,
      vsm: { alphaTestedShadowMaxDistance: 5.0 }
    });
    const camera = new PerspectiveCamera({ fovDegrees: 42, near: 0.2, far: 500, aspect: W3 / H3 });
    camera.position.set(0, 16.0, 34.0);
    camera.lookAt({ x: 0, y: 2.0, z: 3.0 });
    camera.update();
    const view = renderer.createView({ scene, camera, target, fixedExposure: 1.5, temporal: false });

    const renderFrame = async (frames = 6) => {
      await renderer.prepare(scene);
      const goal = renderer.frame_count + frames;
      while (renderer.frame_count < goal) {
        renderer.render(view);
        await new Promise((r) => setTimeout(r, 8));
      }
      await renderer.device.queue.onSubmittedWorkDone();
      assert.deepEqual(gpuErrors, [], `Part 3 GPU errors: ${gpuErrors.join("; ")}`);
      const pixels = await readTextureRgba8(renderer.device, target, W3, H3);
      const idTex = renderer.viewStates.get(view)?.seed?.oracleIdentityTexture();
      assert.ok(idTex, "Identity texture must exist");
      const idData = await readTextureR32Uint(renderer.device, idTex, W3, H3);
      return { pixels, idData };
    };

    try {
      for (let i = 0; i < 3; i++) {
        trees[i].impostor = renderer.bakeOctahedralImpostor(trees[i], {
          gridSize: 8,
          cellSize: 128,
          alphaCutoff: cutoffs[i]
        });
      }
      scene.impostorSwitchPixels = 2000;

      // Frame 3A (fresh VSM atlas): Impostor VSM shadows (alphaTestedShadowMaxDistance = 5.0 -> 3D alpha-tested shadows culled at d=34m, IMPOSTOR_VSM_SHADOW_RASTER_WGSL active!)
      renderer.setVsmSettings({ alphaTestedShadowMaxDistance: 5.0 });
      const impVsmShot = await renderFrame(8);

      // Frame 3B: 3D VG VSM shadows (alphaTestedShadowMaxDistance = 0 -> 3D foliage shadows active) for parity comparison
      renderer.setVsmSettings({ alphaTestedShadowMaxDistance: 0 });
      // Perturb sun direction by 0.01 rad (> sunDirectionHysteresisRad=0.002) to force fresh VSM static page rebuild
      scene.physical_environment.setSun([(sDir[0] + 0.01) / sLen, sDir[1] / sLen, sDir[2] / sLen], [4.5, 4.3, 4.0]);
      const vgVsmShot = await renderFrame(8);

      // Measure unshadowed lit ground baseline after parking trees below ground
      for (let i = 0; i < trees.length; i++) trees[i].position.set(xPositions[i], -200, zPositions[i]);
      scene.physical_environment.setSun([sDir[0] / sLen, sDir[1] / sLen, sDir[2] / sLen], [4.5, 4.3, 4.0]);
      const baseGroundShot = await renderFrame(6);
      const litGroundBand = measureGroundShadowPixels(baseGroundShot.pixels, baseGroundShot.idData, W3, H3, 20, W3 - 20, 120, 235, 0);
      const litGroundLuma = litGroundBand.meanLuma;
      const shadowThreshold = litGroundLuma * 0.72;

      // Measure each of the 3 horizontal thirds (left=0.25, center=0.45, right=0.65)
      const thirds = [
        [0, 128],
        [128, 256],
        [256, 384]
      ];
      const impVsmMetrics = cutoffs.map((c, i) => {
        const [x0, x1] = thirds[i];
        const imp = measureImpostorStats(impVsmShot.pixels, impVsmShot.idData, W3, H3, x0, x1);
        const sh = measureGroundShadowPixels(impVsmShot.pixels, impVsmShot.idData, W3, H3, x0, x1, 110, 250, shadowThreshold);
        return { cutoff: c, impostorPx: imp.count, shadowPx: sh.shadowPx, groundMinLuma: Number(sh.minLuma.toFixed(4)) };
      });
      const vgVsmMetrics = cutoffs.map((c, i) => {
        const [x0, x1] = thirds[i];
        const sh = measureGroundShadowPixels(vgVsmShot.pixels, vgVsmShot.idData, W3, H3, x0, x1, 110, 250, shadowThreshold);
        return { cutoff: c, shadowPx: sh.shadowPx, groundMinLuma: Number(sh.minLuma.toFixed(4)) };
      });

      const diff = buildDiffHeatmap(impVsmShot.pixels, vgVsmShot.pixels, W3, H3, 5);
      images.push({
        name: "r108-cutoff-sync-impostor-vsm.png",
        width: W3,
        height: H3,
        pngBase64: await encodePngBase64(impVsmShot.pixels, W3, H3)
      });
      images.push({
        name: "r108-cutoff-sync-3d-vsm.png",
        width: W3,
        height: H3,
        pngBase64: await encodePngBase64(vgVsmShot.pixels, W3, H3)
      });
      images.push({
        name: "r108-cutoff-sync-diff-heat.png",
        width: W3,
        height: H3,
        pngBase64: await encodePngBase64(diff.pixels, W3, H3)
      });
      const crop025 = zoomCrop4x(impVsmShot.pixels, W3, H3, 94, 130, 80, 64);
      const crop075 = zoomCrop4x(impVsmShot.pixels, W3, H3, 290, 130, 80, 64);
      const cropRow = stitchRow([crop025.pixels, crop075.pixels], crop025.width, crop025.height);
      images.push({
        name: "r108-cutoff-025-vs-075-crop4x.png",
        width: cropRow.width,
        height: cropRow.height,
        pngBase64: await encodePngBase64(cropRow.pixels, cropRow.width, cropRow.height)
      });

      const p3Backing = renderer._graphics.impostorAtlas.getBackingTextures();
      const bakedLayerCovs = [];
      for (let i = 0; i < 3; i++) {
        const m0 = await readAtlasLayerMipAlpha(renderer.device, p3Backing.albedoAlpha, trees[i].impostor.layerIndex, 0);
        const c = extractCellAlpha(m0.alpha, m0.dim, 4, 4, 128);
        bakedLayerCovs.push({
          layer: trees[i].impostor.layerIndex,
          cutoff: cutoffs[i],
          mip0Cell44Cov: Number(measureImpostorCellCoverageCpu(c, 128, cutoffs[i]).toFixed(4))
        });
      }

      part3 = {
        litGroundLuma: Number(litGroundLuma.toFixed(4)),
        shadowThreshold: Number(shadowThreshold.toFixed(4)),
        bakedLayerCovs,
        impostorVsm: impVsmMetrics,
        vg3dVsm: vgVsmMetrics,
        impostorVs3dDiff: {
          meanAbsRgb: Number(diff.meanAbsRgb.toFixed(4)),
          maxAbsRgb: diff.maxAbsRgb,
          diffPixelsOver4: diff.diffPixelsOver4
        }
      };

      try {
        assert.ok(
          impVsmMetrics[0].impostorPx > impVsmMetrics[1].impostorPx &&
            impVsmMetrics[1].impostorPx > impVsmMetrics[2].impostorPx,
          `Main-view impostor silhouette must shrink monotonically with cutoff 0.25->0.45->0.65 (retired 0.44 floor): ${JSON.stringify(part3)}`
        );
        assert.ok(
          impVsmMetrics[0].shadowPx > impVsmMetrics[1].shadowPx &&
            impVsmMetrics[1].shadowPx > impVsmMetrics[2].shadowPx &&
            impVsmMetrics[2].shadowPx > 30,
          `Impostor VSM shadow must shrink monotonically with cutoff 0.25->0.45->0.65 (retired 0.42 floor): ${JSON.stringify(part3)}`
        );
      } catch (err) {
        if (err && typeof err === "object") {
          err.oracleSummary = { oracle: "r108-foliage-coverage", passed: false, gpuErrors, part1, part2, part3, images };
        }
        throw err;
      }
    } finally {
      target.destroy();
      renderer.destroy();
    }
  }

  return {
    oracle: "r108-foliage-coverage",
    passed: true,
    gpuErrors,
    part1,
    part2,
    part3,
    images
  };
}
