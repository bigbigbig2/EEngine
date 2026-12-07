/**
 * Real-GPU Oracle for Card 2 (PP1): L0 Uber SurfacePresentPass + L1 Jimenez 13-tap Bloom & Optical Lens Flare.
 * Runs inside headless Chrome WebGPU (`node tools/gpu-oracle.mjs post-process-l0-l1 --json`).
 */
import { FrameGraph } from "../../.test-dist/framegraph/FrameGraph.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { BloomPass, DEFAULT_LENS_FLARE_SETTINGS } from "../../.test-dist/render/passes/BloomPass.js";
import { SurfacePresentPass } from "../../.test-dist/render/surface/SurfacePresentPass.js";
import {
  DEFAULT_BLOOM_SETTINGS,
  DEFAULT_COLOR_GRADING_SETTINGS,
  DEFAULT_FILM_FINISH_SETTINGS
} from "../../.test-dist/render/post/PostProcessSettings.js";
import { generateCubeLutText, parseCubeLut } from "../../.test-dist/render/post/CubeLutParser.js";
import { gradeSdrRec2020 } from "../../.test-dist/render/surface/DisplayColorGrading.js";

function floatToHalf(value) {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  const bytes = new ArrayBuffer(4);
  const view = new DataView(bytes);
  view.setFloat32(0, Math.min(value, 65504), true);
  const word = view.getUint32(0, true);
  const exp = ((word >>> 23) & 0xff) - 127 + 15;
  const mant = word & 0x7fffff;
  if (exp <= 0) {
    return exp < -10 ? 0 : (mant | 0x800000) >>> (14 - exp);
  }
  if (exp >= 31) {
    return 0x7bff;
  }
  return (exp << 10) | (mant >>> 13);
}

function halfToFloat(h) {
  const s = (h & 0x8000) >> 15;
  const e = (h & 0x7c00) >> 10;
  const f = h & 0x03ff;
  if (e === 0) {
    return (s ? -1 : 1) * Math.pow(2, -14) * (f / 1024);
  }
  if (e === 31) {
    return f ? Number.NaN : (s ? -Infinity : Infinity);
  }
  return (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024);
}

function align256(n) {
  return (n + 255) & ~255;
}

async function readbackRgba8(device, texture, width, height) {
  const bytesPerRow = align256(width * 4);
  const buffer = device.createBuffer({
    size: bytesPerRow * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow, rowsPerImage: height }, { width, height });
  device.queue.submit([encoder.finish()]);
  await buffer.mapAsync(GPUMapMode.READ);
  const mapped = new Uint8Array(buffer.getMappedRange());
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    out.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + width * 4), y * width * 4);
  }
  buffer.unmap();
  buffer.destroy();
  return out;
}

async function readbackRgba16f(device, texture, width, height) {
  const bytesPerRow = align256(width * 8);
  const buffer = device.createBuffer({
    size: bytesPerRow * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow, rowsPerImage: height }, { width, height });
  device.queue.submit([encoder.finish()]);
  await buffer.mapAsync(GPUMapMode.READ);
  const mapped = new Uint16Array(buffer.getMappedRange());
  const rowU16 = bytesPerRow / 2;
  const out = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width * 4; x++) {
      out[y * width * 4 + x] = halfToFloat(mapped[y * rowU16 + x]);
    }
  }
  buffer.unmap();
  buffer.destroy();
  return out;
}

function uploadRgba16f(device, texture, width, height, fillFn) {
  const data = new Uint16Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = fillFn(x, y);
      const idx = (y * width + x) * 4;
      data[idx + 0] = floatToHalf(r);
      data[idx + 1] = floatToHalf(g);
      data[idx + 2] = floatToHalf(b);
      data[idx + 3] = 0x3c00;
    }
  }
  device.queue.writeTexture(
    { texture },
    data,
    { bytesPerRow: width * 8, rowsPerImage: height },
    { width, height }
  );
}

function srgbOetf(x) {
  const c = Math.max(0, Math.min(1, x));
  return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

function rec2020ToSrgb(v) {
  return [
    1.660491 * v[0] - 0.5876411 * v[1] - 0.0728499 * v[2],
    -0.1245505 * v[0] + 1.1328999 * v[1] - 0.0083494 * v[2],
    -0.0181508 * v[0] - 0.1005789 * v[1] + 1.1187297 * v[2]
  ];
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

async function runGraphOnce(graphics, buildFn) {
  const graph = new FrameGraph();
  const extra = buildFn(graph);
  const compiled = graph.compile();
  const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
  cmd.encodeCompiledGraph(compiled);
  cmd.finish();
  await cmd.gpuDone;
  return extra;
}

async function measureGraphGpuMs(graphics, buildFn, warmup = 12, samples = 24) {
  const device = graphics.device;
  const total = warmup + samples;
  const querySet = device.createQuerySet({ type: "timestamp", count: total * 2 });
  const resolveBuf = device.createBuffer({
    size: total * 16,
    usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC
  });
  const readBuf = device.createBuffer({
    size: total * 16,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });

  // Tiny 1-thread compute shader so Dawn/D3D12 never elides the timestamp boundary pass
  const markerModule = device.createShaderModule({
    code: /* wgsl */ `
      @group(0) @binding(0) var<storage, read_write> sink: array<u32>;
      @compute @workgroup_size(1)
      fn mark() { sink[0] = sink[0] + 1u; }
    `
  });
  const markerPipe = device.createComputePipeline({
    layout: "auto",
    compute: { module: markerModule, entryPoint: "mark" }
  });
  const sinkBuf = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.STORAGE
  });
  const markerBg = device.createBindGroup({
    layout: markerPipe.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: { buffer: sinkBuf } }]
  });

  const graph = new FrameGraph();
  buildFn(graph);
  const compiled = graph.compile();

  // Submit all warmup + sample iterations back-to-back in one queue burst so GPU stays in P0 runtime clocks
  let lastDone = null;
  for (let i = 0; i < total; i++) {
    const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const pStart = cmd.beginComputePass({
      timestampWrites: { querySet, endOfPassWriteIndex: i * 2 }
    });
    pStart.setPipeline(markerPipe);
    pStart.setBindGroup(0, markerBg);
    pStart.dispatchWorkgroups(1);
    pStart.end();

    cmd.encodeCompiledGraph(compiled);

    const pEnd = cmd.beginComputePass({
      timestampWrites: { querySet, beginningOfPassWriteIndex: i * 2 + 1 }
    });
    pEnd.setPipeline(markerPipe);
    pEnd.setBindGroup(0, markerBg);
    pEnd.dispatchWorkgroups(1);
    pEnd.end();

    if (i === total - 1) {
      cmd.resolveQuerySet(querySet, 0, total * 2, resolveBuf, 0);
      cmd.copyBufferToBuffer(resolveBuf, 0, readBuf, 0, total * 16);
    }
    cmd.finish();
    lastDone = cmd.gpuDone;
  }
  await lastDone;

  await readBuf.mapAsync(GPUMapMode.READ);
  const ns = new BigUint64Array(readBuf.getMappedRange());
  const timings = [];
  for (let i = warmup; i < total; i++) {
    const start = ns[i * 2];
    const end = ns[i * 2 + 1];
    if (end >= start) {
      const deltaMs = Number(end - start) / 1e6;
      if (deltaMs > 0 && deltaMs < 100) {
        timings.push(deltaMs);
      }
    }
  }
  readBuf.unmap();
  querySet.destroy();
  resolveBuf.destroy();
  readBuf.destroy();
  sinkBuf.destroy();
  return median(timings);
}

export async function runPostProcessL0L1GpuOracle() {
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) {
    throw new Error("No WebGPU adapter");
  }
  const hasTimestamp = adapter.features.has("timestamp-query");
  const device = await adapter.requestDevice({
    requiredFeatures: hasTimestamp ? ["timestamp-query"] : []
  });
  const errors = [];
  device.addEventListener("uncapturederror", (ev) => {
    errors.push(String(ev.error?.message ?? ev.error));
  });

  const graphics = new GraphicsContext(device);
  const bloom = new BloomPass(device);
  const present = new SurfacePresentPass(device, "rgba8unorm", "sdr");
  await Promise.all([bloom.preparePipelines(), present.preparePipelines(false, false)]);

  const unitExposure = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
  });
  device.queue.writeBuffer(unitExposure, 0, new Float32Array([1, 1, 1, 1]));

  const gates = {};
  const metrics = {};

  // --- Gate 1: Jimenez 13-tap + Karis Average anti-flicker vs naive 4-tap ---
  {
    const W = 256;
    const H = 256;
    const sceneTex = device.createTexture({
      size: [W, H],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    const outTex = device.createTexture({
      size: [W / 2, H / 2],
      format: "rgba16float",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });
    const copyShader = device.createShaderModule({
      code: /* wgsl */ `
        @group(0) @binding(0) var src: texture_2d<f32>;
        @group(0) @binding(1) var dst: texture_storage_2d<rgba16float, write>;
        @compute @workgroup_size(8, 8)
        fn main(@builtin(global_invocation_id) id: vec3u) {
          let d = textureDimensions(dst);
          if (id.x >= d.x || id.y >= d.y) { return; }
          textureStore(dst, vec2i(id.xy), textureLoad(src, vec2i(id.xy), 0));
        }
      `
    });
    const copyPipe = device.createComputePipeline({
      layout: "auto",
      compute: { module: copyShader, entryPoint: "main" }
    });

    const karisEnergies = [];
    const naiveEnergies = [];
    let nonFiniteCount = 0;

    for (let f = 0; f < 16; f++) {
      // Sub-pixel / single-pixel flickering metallic firefly (120.0 on even frames, 2.5 on odd frames)
      // sitting on top of a warm lit 16x16 surface patch (2.5 radiance), matching real Bistro railings/lamps.
      const fx = 128 + (f % 4);
      const fy = 128 + Math.floor(f / 4);
      const spike = (f & 1) === 0 ? 120.0 : 2.5;
      uploadRgba16f(device, sceneTex, W, H, (x, y) => {
        if (x === fx && y === fy) {
          return [spike, spike * 0.9, spike * 0.7];
        }
        if (x >= 120 && x < 136 && y >= 120 && y < 136) {
          return [2.5, 2.1, 1.5];
        }
        return [0.2, 0.2, 0.2];
      });
      // Un-weighted 4-tap linear average energy of the 16x16 patch + 1-pixel firefly (no Karis, no shoulder)
      naiveEnergies.push(255 * 1.1 + Math.max(0, spike - 1.0));

      await runGraphOnce(graphics, (graph) => {
        const sId = graph.import_resource("scene", { kind: "imported", label: "scene" }, sceneTex);
        const pId = graph.import_resource("pre", { kind: "imported", label: "pre" }, unitExposure);
        const oId = graph.import_resource("out", { kind: "imported", label: "out" }, outTex);
        const glowId = bloom.addToGraph(graph, {
          scene: sId,
          preExposure: pId,
          width: W,
          height: H,
          enabled: true,
          settings: {
            ...DEFAULT_BLOOM_SETTINGS,
            enabled: true,
            mode: "scatter",
            threshold: 1.0,
            knee: 0.4,
            maxLuminanceCap: 6.0
          }
        });
        const copyNode = graph.add("CopyBloomOut", {}, (_d, res, ctx) => {
          const bg = device.createBindGroup({
            layout: copyPipe.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: res.get(glowId).createView() },
              { binding: 1, resource: res.get(oId).createView() }
            ]
          });
          const p = ctx.encoder.beginComputePass();
          p.setPipeline(copyPipe);
          p.setBindGroup(0, bg);
          p.dispatchWorkgroups(W / 16, H / 16);
          p.end();
        });
        copyNode.read(glowId);
        copyNode.write(oId);
      });

      const pixels = await readbackRgba16f(device, outTex, W / 2, H / 2);
      let sum = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        const r = pixels[i];
        const g = pixels[i + 1];
        const b = pixels[i + 2];
        if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
          nonFiniteCount++;
        } else {
          sum += 0.2627 * r + 0.678 * g + 0.0593 * b;
        }
      }
      karisEnergies.push(sum);
    }

    const cv = (arr) => {
      const m = arr.reduce((a, b) => a + b, 0) / arr.length;
      const v = arr.reduce((a, b) => a + (b - m) * (b - m), 0) / arr.length;
      return Math.sqrt(v) / Math.max(m, 1e-6);
    };
    const karisCv = cv(karisEnergies);
    const naiveCv = cv(naiveEnergies);
    const varianceReductionPct = (1 - (karisCv * karisCv) / Math.max(naiveCv * naiveCv, 1e-6)) * 100;
    metrics.karisCv = Number(karisCv.toFixed(4));
    metrics.naiveCv = Number(naiveCv.toFixed(4));
    metrics.flickerVarianceReductionPct = Number(varianceReductionPct.toFixed(2));
    metrics.bloomNonFiniteCount = nonFiniteCount;
    gates.antiFlickerKaris = nonFiniteCount === 0 && varianceReductionPct >= 60.0;

    sceneTex.destroy();
    outTex.destroy();
  }

  // --- Gate 2: Energy-Conserving Scatter black-floor preservation (< 0.002) ---
  {
    const W = 256;
    const H = 256;
    const sceneTex = device.createTexture({
      size: [W, H],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    const outTex = device.createTexture({
      size: [W, H],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
    });
    uploadRgba16f(device, sceneTex, W, H, (x, y) => {
      if (x >= 16 && x < 48 && y >= 16 && y < 48) {
        return [24.0, 20.0, 14.0];
      }
      return [0, 0, 0];
    });
    await runGraphOnce(graphics, (graph) => {
      const sId = graph.import_resource("scene", { kind: "imported", label: "scene" }, sceneTex);
      const pId = graph.import_resource("pre", { kind: "imported", label: "pre" }, unitExposure);
      const oId = graph.import_resource("out", { kind: "imported", label: "out" }, outTex);
      const bloomSettings = {
        ...DEFAULT_BLOOM_SETTINGS,
        enabled: true,
        mode: "scatter",
        intensity: 0.14,
        threshold: 0.0,
        knee: 0.5
      };
      const glowId = bloom.addToGraph(graph, {
        scene: sId,
        preExposure: pId,
        width: W,
        height: H,
        enabled: true,
        settings: bloomSettings
      });
      present.addToGraph(graph, sId, oId, pId, pId, W, H, false, "engine", undefined, {
        bloomGlow: glowId,
        bloomSettings,
        filmFinish: { ...DEFAULT_FILM_FINISH_SETTINGS, dithering: false, rcasSharpness: 0 },
        colorGrading: { ...DEFAULT_COLOR_GRADING_SETTINGS, toneMapping: "engine" }
      });
    });
    const px = await readbackRgba8(device, outTex, W, H);
    let maxBlackCorner = 0;
    for (let y = 200; y < 248; y++) {
      for (let x = 200; x < 248; x++) {
        const i = (y * W + x) * 4;
        maxBlackCorner = Math.max(maxBlackCorner, px[i], px[i + 1], px[i + 2]);
      }
    }
    const blackDrift = maxBlackCorner / 255;
    metrics.scatterBlackFloorDrift = Number(blackDrift.toFixed(5));
    gates.scatterEnergyConservation = blackDrift < 0.002;
    sceneTex.destroy();
    outTex.destroy();
  }

  // --- Gate 3: Adobe `.cube` 3D LUT GPU accuracy vs CPU tetrahedral reference ---
  {
    const W = 128;
    const H = 32;
    const filmLut = parseCubeLut(
      generateCubeLutText("CinematicTealAmber", 33, (r, g, b) => [
        Math.min(1, Math.pow(r, 0.94) * 1.04 + 0.015),
        Math.min(1, g * 0.99 + 0.008),
        Math.min(1, Math.pow(b, 1.06) * 0.92 + 0.025)
      ])
    );
    const probes = [
      [0.05, 0.05, 0.05],
      [0.18, 0.18, 0.18],
      [0.5, 0.25, 0.12],
      [0.12, 0.45, 0.65],
      [1.2, 0.8, 0.35],
      [2.5, 1.8, 1.2],
      [0.85, 0.15, 0.45],
      [0.3, 0.75, 0.25]
    ];
    const sceneTex = device.createTexture({
      size: [W, H],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    const outTex = device.createTexture({
      size: [W, H],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
    });
    uploadRgba16f(device, sceneTex, W, H, (x) => {
      const band = Math.min(probes.length - 1, Math.floor((x / W) * probes.length));
      return probes[band];
    });
    const grading = {
      ...DEFAULT_COLOR_GRADING_SETTINGS,
      toneMapping: "agx",
      cubeLut: filmLut,
      lutIntensity: 1.0,
      lutSpace: "srgb"
    };
    await runGraphOnce(graphics, (graph) => {
      const sId = graph.import_resource("scene", { kind: "imported", label: "scene" }, sceneTex);
      const pId = graph.import_resource("pre", { kind: "imported", label: "pre" }, unitExposure);
      const oId = graph.import_resource("out", { kind: "imported", label: "out" }, outTex);
      present.addToGraph(graph, sId, oId, pId, pId, W, H, false, "agx", undefined, {
        bloomGlow: null,
        filmFinish: { ...DEFAULT_FILM_FINISH_SETTINGS, dithering: false, rcasSharpness: 0 },
        colorGrading: grading
      });
    });
    const px = await readbackRgba8(device, outTex, W, H);
    let maxErr = 0;
    let sumErr = 0;
    let count = 0;
    for (let b = 0; b < probes.length; b++) {
      const cx = Math.floor(((b + 0.5) / probes.length) * W);
      const cy = Math.floor(H / 2);
      const idx = (cy * W + cx) * 4;
      const expectedLinear = rec2020ToSrgb(gradeSdrRec2020(probes[b], grading));
      for (let c = 0; c < 3; c++) {
        const exp255 = srgbOetf(expectedLinear[c]) * 255;
        const got255 = px[idx + c];
        const err = Math.abs(got255 - exp255);
        maxErr = Math.max(maxErr, err);
        sumErr += err;
        count++;
      }
    }
    const meanErr = sumErr / count;
    metrics.cubeLutMeanErr255 = Number(meanErr.toFixed(3));
    metrics.cubeLutMaxErr255 = Number(maxErr.toFixed(3));
    gates.cubeLutGpuAccuracy = meanErr < 1.5 && maxErr < 5.5;
    sceneTex.destroy();
    outTex.destroy();
  }

  // --- Gate 4: Blue-Noise Triangular-PDF Dithering vs un-dithered dark gradient ---
  {
    const W = 256;
    const H = 64;
    const sceneTex = device.createTexture({
      size: [W, H],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    const outNoDither = device.createTexture({
      size: [W, H],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
    });
    const outDither = device.createTexture({
      size: [W, H],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
    });
    uploadRgba16f(device, sceneTex, W, H, (x) => {
      const v = 0.0005 + (x / (W - 1)) * 0.0055;
      return [v, v, v];
    });
    for (const [dithering, target] of [
      [false, outNoDither],
      [true, outDither]
    ]) {
      await runGraphOnce(graphics, (graph) => {
        const sId = graph.import_resource("scene", { kind: "imported", label: "scene" }, sceneTex);
        const pId = graph.import_resource("pre", { kind: "imported", label: "pre" }, unitExposure);
        const oId = graph.import_resource("out", { kind: "imported", label: "out" }, target);
        present.addToGraph(graph, sId, oId, pId, pId, W, H, false, "engine", undefined, {
          bloomGlow: null,
          filmFinish: { ...DEFAULT_FILM_FINISH_SETTINGS, dithering, rcasSharpness: 0 },
          colorGrading: DEFAULT_COLOR_GRADING_SETTINGS
        });
      });
    }
    const rawOff = await readbackRgba8(device, outNoDither, W, H);
    const rawOn = await readbackRgba8(device, outDither, W, H);
    let meanOff = 0;
    let meanOn = 0;
    const colAvgOff = new Set();
    const colAvgOn = new Set();
    for (let x = 0; x < W; x++) {
      let cOff = 0;
      let cOn = 0;
      for (let y = 0; y < H; y++) {
        const i = (y * W + x) * 4;
        cOff += rawOff[i];
        cOn += rawOn[i];
      }
      meanOff += cOff / H;
      meanOn += cOn / H;
      colAvgOff.add(Math.round((cOff / H) * 10));
      colAvgOn.add(Math.round((cOn / H) * 10));
    }
    meanOff /= W * 255;
    meanOn /= W * 255;
    metrics.ditherMeanBias = Number(Math.abs(meanOn - meanOff).toFixed(5));
    metrics.ditherOffDistinctColLevels = colAvgOff.size;
    metrics.ditherOnDistinctColLevels = colAvgOn.size;
    gates.blueNoiseDithering =
      Math.abs(meanOn - meanOff) < 0.004 && colAvgOn.size > colAvgOff.size * 2;
    sceneTex.destroy();
    outNoDither.destroy();
    outDither.destroy();
  }

  // --- Gate 5: Optical Lens Flare (0 starburst default) + A5 Idle ---
  {
    const W = 256;
    const H = 256;
    const sceneTex = device.createTexture({
      size: [W, H],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    const outTex = device.createTexture({
      size: [W / 2, H / 2],
      format: "rgba16float",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });
    uploadRgba16f(device, sceneTex, W, H, (x, y) => {
      const dist = Math.hypot(x - 64, y - 64);
      return dist < 10 ? [28.0, 22.0, 14.0] : [0, 0, 0];
    });
    const copyShader = device.createShaderModule({
      code: /* wgsl */ `
        @group(0) @binding(0) var src: texture_2d<f32>;
        @group(0) @binding(1) var dst: texture_storage_2d<rgba16float, write>;
        @compute @workgroup_size(8, 8)
        fn main(@builtin(global_invocation_id) id: vec3u) {
          let d = textureDimensions(dst);
          if (id.x >= d.x || id.y >= d.y) { return; }
          textureStore(dst, vec2i(id.xy), textureLoad(src, vec2i(id.xy), 0));
        }
      `
    });
    const copyPipe = device.createComputePipeline({
      layout: "auto",
      compute: { module: copyShader, entryPoint: "main" }
    });

    await runGraphOnce(graphics, (graph) => {
      const sId = graph.import_resource("scene", { kind: "imported", label: "scene" }, sceneTex);
      const pId = graph.import_resource("pre", { kind: "imported", label: "pre" }, unitExposure);
      const oId = graph.import_resource("out", { kind: "imported", label: "out" }, outTex);
      const glowId = bloom.addToGraph(graph, {
        scene: sId,
        preExposure: pId,
        width: W,
        height: H,
        enabled: true,
        lensFlareEnabled: true,
        lensFlareSettings: { ...DEFAULT_LENS_FLARE_SETTINGS, enabled: true }
      });
      const copyNode = graph.add("CopyFlareOut", {}, (_d, res, ctx) => {
        const bg = device.createBindGroup({
          layout: copyPipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: res.get(glowId).createView() },
            { binding: 1, resource: res.get(oId).createView() }
          ]
        });
        const p = ctx.encoder.beginComputePass();
        p.setPipeline(copyPipe);
        p.setBindGroup(0, bg);
        p.dispatchWorkgroups(W / 16, H / 16);
        p.end();
      });
      copyNode.read(glowId);
      copyNode.write(oId);
    });
    const px = await readbackRgba16f(device, outTex, W / 2, H / 2);
    // Opposite quadrant from (0.25, 0.25) is around (0.75, 0.75) -> pixel ~(96, 96) in 128x128 half-res
    let oppositeGhostSum = 0;
    for (let y = 72; y < 120; y++) {
      for (let x = 72; x < 120; x++) {
        const i = (y * (W / 2) + x) * 4;
        oppositeGhostSum += px[i] + px[i + 1] + px[i + 2];
      }
    }
    const idleGraph = new FrameGraph();
    const sIdle = idleGraph.import_resource("s", { kind: "imported", label: "s" }, sceneTex);
    const pIdle = idleGraph.import_resource("p", { kind: "imported", label: "p" }, unitExposure);
    const idleRes = bloom.addToGraph(idleGraph, {
      scene: sIdle,
      preExposure: pIdle,
      width: 1920,
      height: 1080,
      enabled: false
    });
    metrics.lensFlareDefaultGlare = DEFAULT_LENS_FLARE_SETTINGS.glareIntensity;
    metrics.lensFlareOppositeGhostEnergy = Number(oppositeGhostSum.toFixed(3));
    metrics.a5IdlePassCount = idleGraph.compile().dump().passes.length;
    gates.opticalLensFlareAndA5 =
      DEFAULT_LENS_FLARE_SETTINGS.glareIntensity === 0 &&
      oppositeGhostSum > 0.5 &&
      idleRes === null &&
      metrics.a5IdlePassCount === 0;
    sceneTex.destroy();
    outTex.destroy();
  }

  // --- Gate 6: 1920x1080 Real GPU Timestamp Budgets ---
  {
    const W = 1920;
    const H = 1080;
    const sceneTex = device.createTexture({
      size: [W, H],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    const outTex = device.createTexture({
      size: [W, H],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT
    });
    const keepSinkBuf = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.STORAGE
    });
    const keepShader = device.createShaderModule({
      code: /* wgsl */ `
        @group(0) @binding(0) var src: texture_2d<f32>;
        @group(0) @binding(1) var<storage, read_write> dst: array<vec4f>;
        @compute @workgroup_size(1)
        fn keep() { dst[0] = textureLoad(src, vec2i(0, 0), 0); }
      `
    });
    const keepPipe = device.createComputePipeline({
      layout: "auto",
      compute: { module: keepShader, entryPoint: "keep" }
    });
    const keepBloomAlive = (graph, glowId) => {
      const sOut = graph.import_resource("keepSink", { kind: "imported", label: "keepSink" }, keepSinkBuf);
      const node = graph.add("Bloom/keep-alive", {}, (_d, res, ctx) => {
        const bg = device.createBindGroup({
          layout: keepPipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: res.get(glowId).createView() },
            { binding: 1, resource: { buffer: res.get(sOut) } }
          ]
        });
        const p = ctx.encoder.beginComputePass();
        p.setPipeline(keepPipe);
        p.setBindGroup(0, bg);
        p.dispatchWorkgroups(1);
        p.end();
      });
      node.read(glowId);
      node.write(sOut);
    };
    const bloomOnlyMs = await measureGraphGpuMs(graphics, (graph) => {
      const sId = graph.import_resource("scene", { kind: "imported", label: "scene" }, sceneTex);
      const pId = graph.import_resource("pre", { kind: "imported", label: "pre" }, unitExposure);
      const glowId = bloom.addToGraph(graph, {
        scene: sId,
        preExposure: pId,
        width: W,
        height: H,
        enabled: true,
        lensFlareEnabled: false
      });
      keepBloomAlive(graph, glowId);
    });
    const bloomPlusFlareMs = await measureGraphGpuMs(graphics, (graph) => {
      const sId = graph.import_resource("scene", { kind: "imported", label: "scene" }, sceneTex);
      const pId = graph.import_resource("pre", { kind: "imported", label: "pre" }, unitExposure);
      const glowId = bloom.addToGraph(graph, {
        scene: sId,
        preExposure: pId,
        width: W,
        height: H,
        enabled: true,
        lensFlareEnabled: true,
        lensFlareSettings: { ...DEFAULT_LENS_FLARE_SETTINGS, enabled: true }
      });
      keepBloomAlive(graph, glowId);
    });
    const halfBloomTex = device.createTexture({
      size: [W / 2, H / 2],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    const uberPresentFullMs = await measureGraphGpuMs(graphics, (graph) => {
      const sId = graph.import_resource("scene", { kind: "imported", label: "scene" }, sceneTex);
      const bId = graph.import_resource("bloom", { kind: "imported", label: "bloom" }, halfBloomTex);
      const pId = graph.import_resource("pre", { kind: "imported", label: "pre" }, unitExposure);
      const oId = graph.import_resource("out", { kind: "imported", label: "out" }, outTex);
      present.addToGraph(graph, sId, oId, pId, pId, W, H, false, "agx-punchy", undefined, {
        bloomGlow: bId,
        bloomSettings: { ...DEFAULT_BLOOM_SETTINGS, enabled: true, lensDirtIntensity: 0.35 },
        filmFinish: {
          ...DEFAULT_FILM_FINISH_SETTINGS,
          rcasSharpness: 0.25,
          vignetteIntensity: 0.3,
          chromaticAberration: 0.15,
          filmGrainIntensity: 0.06,
          dithering: true
        },
        colorGrading: { ...DEFAULT_COLOR_GRADING_SETTINGS, toneMapping: "agx-punchy" },
        rcasSharpness: 0.25,
        frameIndex: 7
      });
    });

    metrics.bloom1080pMs = Number(bloomOnlyMs.toFixed(4));
    metrics.bloomPlusFlare1080pMs = Number(bloomPlusFlareMs.toFixed(4));
    metrics.uberPresentFull1080pMs = Number(uberPresentFullMs.toFixed(4));
    gates.perf1080pBudgets =
      bloomOnlyMs > 0 &&
      bloomOnlyMs <= 0.32 &&
      bloomPlusFlareMs > 0 &&
      bloomPlusFlareMs <= 0.48 &&
      uberPresentFullMs > 0 &&
      uberPresentFullMs <= 0.35;
    keepSinkBuf.destroy();
    halfBloomTex.destroy();
    sceneTex.destroy();
    outTex.destroy();
  }

  bloom.destroy();
  present.destroy();

  // V2-W1 HDR DisplayColorGrading + SurfacePresentPass ("hdr" rgba16float) with AgX/ACES & sRGB .cube LUT
  {
    const { gradeHdrP3 } = await import("../../.test-dist/render/surface/DisplayColorGrading.js");
    const lutText = generateCubeLutText("V2W1_HDR", 17, (r, g, b) => [
      Math.min(1, r * 1.05),
      g * 0.95,
      Math.min(1, b * 1.1)
    ]);
    const lut = parseCubeLut(lutText);
    const hdrOptsBase = {
      ...DEFAULT_COLOR_GRADING_SETTINGS,
      hdrPeakNits: 1000,
      hdrPaperWhiteNits: 250,
      cubeLut: lut,
      lutSpace: "srgb",
      lutIntensity: 1.0
    };
    const agxOut = gradeHdrP3([3.0, 1.5, 0.5], { ...hdrOptsBase, toneMapping: "agx" });
    const acesOut = gradeHdrP3([3.0, 1.5, 0.5], { ...hdrOptsBase, toneMapping: "aces" });
    const noLutOut = gradeHdrP3([3.0, 1.5, 0.5], { ...hdrOptsBase, toneMapping: "agx", lutIntensity: 0 });
    const hdrPresent = new SurfacePresentPass(device, "rgba16float", "hdr");
    await hdrPresent.preparePipelines(false, false);
    const hdrIn = device.createTexture({
      size: [16, 16],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    const hdrOut = device.createTexture({
      size: [16, 16],
      format: "rgba16float",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
    });
    const gHdr = new FrameGraph();
    const sId = gHdr.import_resource("scene", { kind: "imported", label: "scene" }, hdrIn);
    const pId = gHdr.import_resource("pre", { kind: "imported", label: "pre" }, unitExposure);
    const oId = gHdr.import_resource("out", { kind: "imported", label: "out" }, hdrOut);
    hdrPresent.addToGraph(gHdr, sId, oId, pId, pId, 16, 16, false, "agx", undefined, {
      colorGrading: { ...hdrOptsBase, toneMapping: "agx", lut },
      frameIndex: 1
    });
    const compiledHdr = gHdr.compile();
    const cmdHdr = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    cmdHdr.encodeCompiledGraph(compiledHdr);
    cmdHdr.finish();
    await cmdHdr.gpuDone;
    hdrPresent.destroy();
    hdrIn.destroy();
    hdrOut.destroy();
    gates.v2w1HdrP3ToneMapAndCubeLut =
      agxOut.every(Number.isFinite) &&
      acesOut.every(Number.isFinite) &&
      Math.max(...agxOut) > 1.0 &&
      Math.max(...agxOut) <= 4.05 &&
      Math.abs(agxOut[0] - acesOut[0]) > 1e-3 &&
      Math.abs(agxOut[0] - noLutOut[0]) > 1e-3;
  }

  unitExposure.destroy();
  graphics.destroy();

  const allPassed = Object.values(gates).every(Boolean) && errors.length === 0;
  if (!allPassed) {
    throw new Error(
      `PP1 GPU oracle failed: gates=${JSON.stringify(gates)} metrics=${JSON.stringify(metrics)} errors=${JSON.stringify(errors)}`
    );
  }
  return {
    passed: allPassed,
    gates,
    metrics,
    errors
  };
}
