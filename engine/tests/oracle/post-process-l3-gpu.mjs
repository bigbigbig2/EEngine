/**
 * Real-GPU Oracle for Card 3 (PP2):
 *  - L3 Multi-Light Contact Shadows (BendSSS: Directional Sun + Top 4 Hero Local Lights, smooth distance fade)
 *  - L3 UE5 64x36x32 3D Bilateral Grid Local Exposure & Clarity (400:1 doorway lift/compress, zero haloing, zero copy Present fusion)
 *  - A5 0 Pass / 0 B idle & 1920x1080 real GPUQuerySet("timestamp") performance gates.
 */
import { FrameGraph } from "../../.test-dist/framegraph/FrameGraph.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import {
  BEND_SSS_MAX_LOCAL_LIGHTS,
  BendScreenSpaceShadowsPass
} from "../../.test-dist/render/lighting/BendScreenSpaceShadowsPass.js";
import {
  LOCAL_EXPOSURE_LOG_MIN,
  LOCAL_EXPOSURE_LOG_SPAN,
  LocalExposurePass
} from "../../.test-dist/render/post/LocalExposurePass.js";
import { SurfacePresentPass } from "../../.test-dist/render/surface/SurfacePresentPass.js";
import {
  DEFAULT_COLOR_GRADING_SETTINGS,
  DEFAULT_FILM_FINISH_SETTINGS,
  DEFAULT_LOCAL_EXPOSURE_SETTINGS
} from "../../.test-dist/render/post/PostProcessSettings.js";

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

function align256(n) {
  return (n + 255) & ~255;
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

async function readbackLayerScalar(device, texture, format, layer, width, height) {
  const bpp = format === "r8unorm" ? 1 : 4;
  const bytesPerRow = align256(width * bpp);
  const buffer = device.createBuffer({
    size: bytesPerRow * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer(
    { texture, origin: { x: 0, y: 0, z: layer } },
    { buffer, bytesPerRow, rowsPerImage: height },
    { width, height, depthOrArrayLayers: 1 }
  );
  device.queue.submit([encoder.finish()]);
  await buffer.mapAsync(GPUMapMode.READ);
  const out = new Float32Array(width * height);
  if (format === "r8unorm") {
    const mapped = new Uint8Array(buffer.getMappedRange());
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        out[y * width + x] = mapped[y * bytesPerRow + x] / 255;
      }
    }
  } else {
    const mapped = new Float32Array(buffer.getMappedRange());
    const stride = bytesPerRow / 4;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        out[y * width + x] = mapped[y * stride + x];
      }
    }
  }
  buffer.unmap();
  buffer.destroy();
  return out;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

/** Simple Reverse-Z perspective matrix looking down -Z from origin (0, 0, 0), near = 0.1, infinite far. */
function makeReverseZPerspective(fovYRad, aspect, near) {
  const f = 1 / Math.tan(fovYRad * 0.5);
  // Column-major: clip.x = (f/aspect)*x, clip.y = f*y, clip.z = near, clip.w = -z
  return new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, 0, -1,
    0, 0, near, 0
  ]);
}

async function runGraphOnce(graphics, buildFn) {
  const graph = new FrameGraph();
  buildFn(graph);
  const compiled = graph.compile();
  const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
  cmd.encodeCompiledGraph(compiled);
  cmd.finish();
  await cmd.gpuDone;
}

async function measureWorkloadGpuMs(graphics, encodeWorkFn, warmup = 10, samples = 24) {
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
  const sinkBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE });
  const markerBg = device.createBindGroup({
    layout: markerPipe.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: { buffer: sinkBuf } }]
  });

  let lastDone = null;
  for (let i = 0; i < total; i++) {
    const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const p0 = cmd.beginComputePass({ timestampWrites: { querySet, endOfPassWriteIndex: i * 2 } });
    p0.setPipeline(markerPipe);
    p0.setBindGroup(0, markerBg);
    p0.dispatchWorkgroups(1);
    p0.end();

    encodeWorkFn(cmd);

    const p1 = cmd.beginComputePass({ timestampWrites: { querySet, beginningOfPassWriteIndex: i * 2 + 1 } });
    p1.setPipeline(markerPipe);
    p1.setBindGroup(0, markerBg);
    p1.dispatchWorkgroups(1);
    p1.end();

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
      const dt = Number(end - start) / 1e6;
      if (dt > 0 && dt < 100) {
        timings.push(dt);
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

/** Renders a deterministic Reverse-Z depth texture with a flat backdrop at z_bg and a raised occluder box at z_occ. */
function renderSyntheticDepth(device, depthTex, width, height, bgDepth, occDepth, cx, cy, halfW, halfH) {
  const module = device.createShaderModule({
    code: /* wgsl */ `
      @vertex fn vs(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4f {
        return vec4f(f32((idx << 1u) & 2u) * 2.0 - 1.0, f32(idx & 2u) * 2.0 - 1.0, 0.0, 1.0);
      }
      @fragment fn fs(@builtin(position) pos: vec4f) -> @builtin(frag_depth) f32 {
        let p = pos.xy;
        let in_box = abs(p.x - ${cx}.0) <= ${halfW}.0 && abs(p.y - ${cy}.0) <= ${halfH}.0;
        return select(${bgDepth}, ${occDepth}, in_box);
      }
    `
  });
  const pipe = device.createRenderPipeline({
    layout: "auto",
    vertex: { module, entryPoint: "vs" },
    fragment: { module, entryPoint: "fs", targets: [] },
    depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" }
  });
  const enc = device.createCommandEncoder();
  const pass = enc.beginRenderPass({
    colorAttachments: [],
    depthStencilAttachment: {
      view: depthTex.createView(),
      depthClearValue: 0.0,
      depthLoadOp: "clear",
      depthStoreOp: "store"
    }
  });
  pass.setPipeline(pipe);
  pass.draw(3);
  pass.end();
  device.queue.submit([enc.finish()]);
}

export async function runPostProcessL3GpuOracle() {
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) {
    throw new Error("No WebGPU adapter");
  }
  const features = [];
  if (adapter.features.has("timestamp-query")) {
    features.push("timestamp-query");
  }
  if (adapter.features.has("texture-formats-tier1")) {
    features.push("texture-formats-tier1");
  }
  const device = await adapter.requestDevice({ requiredFeatures: features });
  const errors = [];
  device.addEventListener("uncapturederror", (ev) => {
    errors.push(String(ev.error?.message ?? ev.error));
  });

  const graphics = new GraphicsContext(device);
  const bendSss = new BendScreenSpaceShadowsPass(device);
  const localExposure = new LocalExposurePass(device);
  const present = new SurfacePresentPass(device, "rgba8unorm", "sdr");
  await Promise.all([localExposure.preparePipelines(), present.preparePipelines(false, false)]);

  const unitExposure = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
  });
  device.queue.writeBuffer(unitExposure, 0, new Float32Array([1, 1, 1, 1]));

  const gates = {};
  const metrics = {};

  // --- Gate 1: Multi-Light BendSSS (4 Hero Local Lights from 4 cardinal directions + distance fade) ---
  {
    const W = 256;
    const H = 256;
    const near = 0.1;
    const vp = makeReverseZPerspective(Math.PI / 3, W / H, near);
    const depthTex = device.createTexture({
      size: [W, H],
      format: "depth32float",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
    });
    // Backdrop at 5.0 m (z_rz = 0.1/5.0 = 0.02), small tabletop cup occluder at 4.85 m (z_rz = 0.02062)
    renderSyntheticDepth(device, depthTex, W, H, 0.02, 0.02062, 128, 128, 6, 6);

    const halfW = Math.ceil(W / 2);
    const halfH = Math.ceil(H / 2);
    const localMaskArray = device.createTexture({
      size: [halfW, halfH, BEND_SSS_MAX_LOCAL_LIGHTS],
      dimension: "2d",
      format: bendSss.outputFormat,
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });

    // 4 Hero Local Lights around the central occluder in front of camera (z = -4.2)
    const heroLights = [
      { channel: 0, tuple: 0, position: [-2.0, 0.0, -4.2], maxDistance: 15 }, // left -> casts shadow right (+X)
      { channel: 1, tuple: 1, position: [2.0, 0.0, -4.2], maxDistance: 15 },  // right -> casts shadow left (-X)
      { channel: 2, tuple: 2, position: [0.0, 2.0, -4.2], maxDistance: 15 },  // top -> casts shadow down (+Y screen)
      { channel: 3, tuple: 3, position: [0.0, -2.0, -4.2], maxDistance: 15 }  // bottom -> casts shadow up (-Y screen)
    ];

    const enc = device.createCommandEncoder();
    bendSss.encodeLocalLights(enc, {
      width: W,
      height: H,
      viewProjection: vp,
      cameraNear: near,
      lights: heroLights,
      depthTexture: depthTex,
      outputArrayTexture: localMaskArray,
      settings: {
        surfaceThickness: 0.008,
        bilinearThreshold: 0.06,
        shadowContrast: 4.0
      }
    });
    device.queue.submit([enc.finish()]);
    await device.queue.onSubmittedWorkDone();

    const probes = [
      { layer: 0, shadow: [71, 64], lit: [56, 64] },
      { layer: 1, shadow: [57, 64], lit: [72, 64] },
      { layer: 2, shadow: [64, 71], lit: [64, 56] },
      { layer: 3, shadow: [64, 57], lit: [64, 72] }
    ];
    const layerResults = [];
    for (const p of probes) {
      const data = await readbackLayerScalar(device, localMaskArray, bendSss.outputFormat, p.layer, halfW, halfH);
      const sVal = data[p.shadow[1] * halfW + p.shadow[0]];
      const lVal = data[p.lit[1] * halfW + p.lit[0]];
      layerResults.push({ layer: p.layer, shadow: Number(sVal.toFixed(3)), lit: Number(lVal.toFixed(3)) });
    }
    metrics.localBendSssLayers = layerResults;
    gates.multiLightBendSss = layerResults.every((r) => r.shadow < 0.35 && r.lit > 0.9);

    depthTex.destroy();
    localMaskArray.destroy();
  }

  // --- Gate 2: UE5 64x36x32 3D Bilateral Grid Local Exposure & Clarity (400:1 doorway contrast, zero halo) ---
  {
    const W = 512;
    const H = 256;
    const sceneTex = device.createTexture({
      size: [W, H],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    const outOff = device.createTexture({
      size: [W, H],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
    });
    const outOn = device.createTexture({
      size: [W, H],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
    });
    // Left half (x < 256): dark indoor archway (0.018 linear with subtle +/-18% woodgrain detail)
    // Right half (x >= 256): bright sunlit Parisian street (5.5 linear with subtle +/-18% facade detail)
    uploadRgba16f(device, sceneTex, W, H, (x, y) => {
      const stripe = ((x >> 3) + (y >> 3)) & 1 ? 1.18 : 0.82;
      if (x < 256) {
        const v = 0.018 * stripe;
        return [v, v * 0.95, v * 0.88];
      }
      const v = 5.5 * stripe;
      return [v, v * 0.96, v * 0.9];
    });

    const leSettings = {
      ...DEFAULT_LOCAL_EXPOSURE_SETTINGS,
      enabled: true,
      highlightContrast: 0.62,
      shadowContrast: 0.62,
      detailStrength: 1.25,
      spatialSigma: 1.4,
      rangeSigma: 1.0
    };

    await runGraphOnce(graphics, (graph) => {
      const sId = graph.import_resource("scene", { kind: "imported", label: "scene" }, sceneTex);
      const pId = graph.import_resource("pre", { kind: "imported", label: "pre" }, unitExposure);
      const oId = graph.import_resource("out", { kind: "imported", label: "out" }, outOff);
      present.addToGraph(graph, sId, oId, pId, pId, W, H, false, "agx", undefined, {
        bloomGlow: null,
        filmFinish: { ...DEFAULT_FILM_FINISH_SETTINGS, dithering: false, rcasSharpness: 0 },
        colorGrading: { ...DEFAULT_COLOR_GRADING_SETTINGS, toneMapping: "agx" }
      });
    });

    await runGraphOnce(graphics, (graph) => {
      const sId = graph.import_resource("scene", { kind: "imported", label: "scene" }, sceneTex);
      const pId = graph.import_resource("pre", { kind: "imported", label: "pre" }, unitExposure);
      const oId = graph.import_resource("out", { kind: "imported", label: "out" }, outOn);
      const gridId = localExposure.addToGraph(graph, {
        scene: sId,
        adaptedExposure: pId,
        preExposure: pId,
        width: W,
        height: H,
        enabled: true,
        settings: leSettings,
        displayExposure: 1.0
      });
      present.addToGraph(graph, sId, oId, pId, pId, W, H, false, "agx", undefined, {
        bloomGlow: null,
        localExposureGrid: gridId,
        localExposure: leSettings,
        localExposureLogMin: LOCAL_EXPOSURE_LOG_MIN,
        localExposureLogSpan: LOCAL_EXPOSURE_LOG_SPAN,
        filmFinish: { ...DEFAULT_FILM_FINISH_SETTINGS, dithering: false, rcasSharpness: 0 },
        colorGrading: { ...DEFAULT_COLOR_GRADING_SETTINGS, toneMapping: "agx" }
      });
    });

    const pxOff = await readbackRgba8(device, outOff, W, H);
    const pxOn = await readbackRgba8(device, outOn, W, H);
    const regionMean = (buf, x0, x1) => {
      let sum = 0;
      let count = 0;
      for (let y = 64; y < 192; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * W + x) * 4;
          sum += (0.2126 * buf[i] + 0.7152 * buf[i + 1] + 0.0722 * buf[i + 2]) / 255;
          count++;
        }
      }
      return sum / count;
    };
    const darkOff = regionMean(pxOff, 40, 200);
    const darkOn = regionMean(pxOn, 40, 200);
    const darkEdgeOn = regionMean(pxOn, 248, 255); // right next to bright doorway edge!
    const brightOff = regionMean(pxOff, 312, 472);
    const brightOn = regionMean(pxOn, 312, 472);
    const brightEdgeOn = regionMean(pxOn, 257, 264);

    // Zero haloing: dark side right next to doorway must NOT be dragged down darkly below dark interior,
    // and bright side right next to doorway must NOT shoot brightly above bright interior.
    const darkEdgeHalo = Math.abs(darkEdgeOn - darkOn);
    const brightEdgeHalo = Math.abs(brightEdgeOn - brightOn);

    metrics.localExposureDarkOff = Number(darkOff.toFixed(4));
    metrics.localExposureDarkOn = Number(darkOn.toFixed(4));
    metrics.localExposureBrightOff = Number(brightOff.toFixed(4));
    metrics.localExposureBrightOn = Number(brightOn.toFixed(4));
    metrics.localExposureDarkEdgeHalo = Number(darkEdgeHalo.toFixed(4));
    metrics.localExposureBrightEdgeHalo = Number(brightEdgeHalo.toFixed(4));
    gates.ue5LocalExposureNoHalo =
      darkOn > darkOff * 1.25 &&
      brightOn < brightOff * 0.96 &&
      darkEdgeHalo < 0.08 &&
      brightEdgeHalo < 0.08;

    sceneTex.destroy();
    outOff.destroy();
    outOn.destroy();
  }

  // --- Gate 3: A5 Zero-Cost Idle ---
  {
    const idleGraph = new FrameGraph();
    const s = idleGraph.import_resource("s", { kind: "imported", label: "s" }, unitExposure);
    const leRes = localExposure.addToGraph(idleGraph, {
      scene: s,
      adaptedExposure: s,
      preExposure: s,
      width: 1920,
      height: 1080,
      enabled: false
    });
    metrics.localExposureIdlePasses = idleGraph.compile().dump().passes.length;
    gates.a5ZeroCostIdle = leRes === null && metrics.localExposureIdlePasses === 0;
  }

  // --- Gate 4: 1920x1080 Real GPU Timestamp Budgets ---
  {
    const W = 1920;
    const H = 1080;
    const near = 0.1;
    const vp = makeReverseZPerspective(Math.PI / 3, W / H, near);
    const depthTex = device.createTexture({
      size: [W, H],
      format: "depth32float",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
    });
    renderSyntheticDepth(device, depthTex, W, H, 0.02, 0.021, 960, 540, 80, 80);

    const sunMask = device.createTexture({
      size: [W, H],
      format: bendSss.outputFormat,
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
    });
    const localArray = device.createTexture({
      size: [Math.ceil(W / 2), Math.ceil(H / 2), BEND_SSS_MAX_LOCAL_LIGHTS],
      dimension: "2d",
      format: bendSss.outputFormat,
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
    });
    const heroLights = [
      { channel: 0, tuple: 0, position: [-3.0, 2.0, -4.5], maxDistance: 18 },
      { channel: 1, tuple: 1, position: [3.0, 2.0, -4.5], maxDistance: 18 },
      { channel: 2, tuple: 2, position: [0.0, 3.5, -5.0], maxDistance: 18 },
      { channel: 3, tuple: 3, position: [1.5, 1.5, -3.5], maxDistance: 18 }
    ];

    const bendSssSunPlus4Ms = await measureWorkloadGpuMs(graphics, (cmd) => {
      bendSss.encode(cmd.gpu_encoder, {
        width: W,
        height: H,
        viewProjection: vp,
        sunDirectionToLight: [0.4, 0.85, 0.34],
        depthTexture: depthTex,
        outputTexture: sunMask
      });
      bendSss.encodeLocalLights(cmd.gpu_encoder, {
        width: W,
        height: H,
        viewProjection: vp,
        cameraNear: near,
        lights: heroLights,
        depthTexture: depthTex,
        outputArrayTexture: localArray
      });
    });

    const hdrTex = device.createTexture({
      size: [W, H],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    const keepSinkBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE });
    const keepShader = device.createShaderModule({
      code: /* wgsl */ `
        @group(0) @binding(0) var grid: texture_3d<f32>;
        @group(0) @binding(1) var<storage, read_write> dst: array<vec4f>;
        @compute @workgroup_size(1)
        fn keep() { dst[0] = textureLoad(grid, vec3i(0, 0, 0), 0); }
      `
    });
    const keepPipe = device.createComputePipeline({
      layout: "auto",
      compute: { module: keepShader, entryPoint: "keep" }
    });
    const leGraph = new FrameGraph();
    const sId = leGraph.import_resource("hdr", { kind: "imported", label: "hdr" }, hdrTex);
    const pId = leGraph.import_resource("pre", { kind: "imported", label: "pre" }, unitExposure);
    const kId = leGraph.import_resource("sink", { kind: "imported", label: "sink" }, keepSinkBuf);
    const gridId = localExposure.addToGraph(leGraph, {
      scene: sId,
      adaptedExposure: pId,
      preExposure: pId,
      width: W,
      height: H,
      enabled: true,
      settings: { ...DEFAULT_LOCAL_EXPOSURE_SETTINGS, enabled: true }
    });
    const keepNode = leGraph.add("LocalExposure/keep", {}, (_d, res, ctx) => {
      const bg = device.createBindGroup({
        layout: keepPipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: res.get(gridId).createView({ dimension: "3d" }) },
          { binding: 1, resource: { buffer: res.get(kId) } }
        ]
      });
      const p = ctx.encoder.beginComputePass();
      p.setPipeline(keepPipe);
      p.setBindGroup(0, bg);
      p.dispatchWorkgroups(1);
      p.end();
    });
    keepNode.read(gridId);
    keepNode.write(kId);
    const compiledLe = leGraph.compile();

    const localExposure1080pMs = await measureWorkloadGpuMs(graphics, (cmd) => {
      cmd.encodeCompiledGraph(compiledLe);
    });

    metrics.bendSssSunPlus4Local1080pMs = Number(bendSssSunPlus4Ms.toFixed(4));
    metrics.localExposure1080pMs = Number(localExposure1080pMs.toFixed(4));
    gates.perf1080pBudgets =
      bendSssSunPlus4Ms > 0 &&
      bendSssSunPlus4Ms <= 0.55 &&
      localExposure1080pMs > 0 &&
      localExposure1080pMs <= 0.22;

    depthTex.destroy();
    sunMask.destroy();
    localArray.destroy();
    hdrTex.destroy();
    keepSinkBuf.destroy();
  }

  bendSss.destroy();
  localExposure.destroy();
  present.destroy();
  unitExposure.destroy();
  graphics.destroy();

  const allPassed = Object.values(gates).every(Boolean) && errors.length === 0;
  if (!allPassed) {
    throw new Error(
      `PP2 GPU oracle failed: gates=${JSON.stringify(gates)} metrics=${JSON.stringify(metrics)} errors=${JSON.stringify(errors)}`
    );
  }
  return { passed: allPassed, gates, metrics, errors };
}
