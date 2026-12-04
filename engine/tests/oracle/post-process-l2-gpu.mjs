import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { FrameGraph } from "../../.test-dist/framegraph/FrameGraph.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { packTemporalSeedCpu } from "../../.test-dist/gpu/FinalPixelAbi.js";
import {
  DEFAULT_DEPTH_OF_FIELD_SETTINGS,
  DEFAULT_MOTION_BLUR_SETTINGS
} from "../../.test-dist/render/post/PostProcessSettings.js";
import { DiaphragmDofPass } from "../../.test-dist/render/post/DiaphragmDofPass.js";
import { MotionBlurPass } from "../../.test-dist/render/post/MotionBlurPass.js";

function f32ToF16(val) {
  const f32 = new Float32Array([val]);
  const u32 = new Uint32Array(f32.buffer)[0];
  const sign = (u32 >>> 16) & 0x8000;
  let exp = ((u32 >>> 23) & 0xff) - 112;
  let mant = u32 & 0x7fffff;
  if (exp <= 0) {
    if (exp < -10) {
      return sign;
    }
    mant = (mant | 0x800000) >>> (1 - exp);
    return sign | (mant >>> 13);
  }
  if (exp >= 31) {
    return sign | 0x7c00;
  }
  return sign | (exp << 10) | (mant >>> 13);
}

function f16ToF32(h) {
  const s = (h & 0x8000) >> 15;
  const e = (h & 0x7c00) >> 10;
  const f = h & 0x03ff;
  if (e === 0) {
    return (s ? -1 : 1) * Math.pow(2, -14) * (f / 1024);
  }
  if (e === 0x1f) {
    return f ? NaN : (s ? -Infinity : Infinity);
  }
  return (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024);
}

function writeRgba16fTexture(device, texture, width, height, fillPixel) {
  const bytesPerRow = Math.ceil((width * 8) / 256) * 256;
  const buf = new Uint16Array((bytesPerRow / 2) * height);
  const rowStride = bytesPerRow / 2;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = fillPixel(x, y);
      const o = y * rowStride + x * 4;
      buf[o + 0] = f32ToF16(r);
      buf[o + 1] = f32ToF16(g);
      buf[o + 2] = f32ToF16(b);
      buf[o + 3] = f32ToF16(a);
    }
  }
  device.queue.writeTexture({ texture }, buf, { bytesPerRow, rowsPerImage: height }, [width, height, 1]);
}

function writeRg32uTexture(device, texture, width, height, fillSeed) {
  const bytesPerRow = Math.ceil((width * 8) / 256) * 256;
  const buf = new Uint32Array((bytesPerRow / 4) * height);
  const rowStride = bytesPerRow / 4;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [w0, w1] = fillSeed(x, y);
      const o = y * rowStride + x * 2;
      buf[o + 0] = w0;
      buf[o + 1] = w1;
    }
  }
  device.queue.writeTexture({ texture }, buf, { bytesPerRow, rowsPerImage: height }, [width, height, 1]);
}

/** Renders a depth32float texture using a simple fullscreen fragment shader with explicit regions. */
function renderDepthRegions(device, depthTex, width, height, wgslDepthExpr) {
  const shader = device.createShaderModule({
    code: /* wgsl */ `
      @vertex
      fn vs(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4f {
        var pos = array<vec2f, 3>(vec2f(-1.0, -3.0), vec2f(3.0, 1.0), vec2f(-1.0, 1.0));
        return vec4f(pos[vid], 0.5, 1.0);
      }
      @fragment
      fn fs(@builtin(position) p: vec4f) -> @builtin(frag_depth) f32 {
        let px = vec2i(p.xy);
        ${wgslDepthExpr}
      }
    `
  });
  const pipe = device.createRenderPipeline({
    layout: "auto",
    vertex: { module: shader, entryPoint: "vs" },
    fragment: { module: shader, entryPoint: "fs", targets: [] },
    depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" }
  });
  const enc = device.createCommandEncoder();
  const rp = enc.beginRenderPass({
    colorAttachments: [],
    depthStencilAttachment: {
      view: depthTex.createView(),
      depthClearValue: 0.0,
      depthLoadOp: "clear",
      depthStoreOp: "store"
    }
  });
  rp.setPipeline(pipe);
  rp.draw(3);
  rp.end();
  device.queue.submit([enc.finish()]);
}

async function readRgba16fTexture(device, texture, width, height) {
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
    const src = new Uint16Array(staging.getMappedRange());
    const out = new Float32Array(width * height * 4);
    const rowStride = bytesPerRow / 2;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const s = y * rowStride + x * 4;
        const d = (y * width + x) * 4;
        out[d + 0] = f16ToF32(src[s + 0]);
        out[d + 1] = f16ToF32(src[s + 1]);
        out[d + 2] = f16ToF32(src[s + 2]);
        out[d + 3] = f16ToF32(src[s + 3]);
      }
    }
    staging.unmap();
    return out;
  } finally {
    staging.destroy();
  }
}

async function measureWorkloadGpuMs(graphics, recordWorkload, warmup = 10, samples = 24) {
  const device = graphics.device;
  const total = warmup + samples;
  const querySet = device.createQuerySet({ type: "timestamp", count: total * 2 });
  const resolveBuf = device.createBuffer({
    size: total * 2 * 8,
    usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC
  });
  const readBuf = device.createBuffer({
    size: total * 2 * 8,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const markerBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE });
  const markerMod = device.createShaderModule({
    code: /* wgsl */ `
      @group(0) @binding(0) var<storage, read_write> m: array<u32>;
      @compute @workgroup_size(1) fn tick() { m[0] = m[0] + 1u; }
    `
  });
  const markerPipe = device.createComputePipeline({
    layout: "auto",
    compute: { module: markerMod, entryPoint: "tick" }
  });
  const markerBg = device.createBindGroup({
    layout: markerPipe.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: { buffer: markerBuf } }]
  });
  const stamp = (cmd, index, endOfPass) => {
    const p = cmd.beginComputePass({
      timestampWrites: endOfPass
        ? { querySet, endOfPassWriteIndex: index }
        : { querySet, beginningOfPassWriteIndex: index }
    });
    p.setPipeline(markerPipe);
    p.setBindGroup(0, markerBg);
    p.dispatchWorkgroups(1);
    p.end();
  };

  try {
    const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    for (let i = 0; i < total; i++) {
      stamp(cmd, i * 2, true);
      recordWorkload(cmd);
      stamp(cmd, i * 2 + 1, false);
    }
    cmd.resolveQuerySet(querySet, 0, total * 2, resolveBuf, 0);
    cmd.copyBufferToBuffer(resolveBuf, 0, readBuf, 0, total * 2 * 8);
    cmd.finish();
    await cmd.gpuDone;

    await readBuf.mapAsync(GPUMapMode.READ);
    const ns = new BigUint64Array(readBuf.getMappedRange());
    const times = [];
    for (let i = warmup; i < total; i++) {
      const t0 = ns[i * 2];
      const t1 = ns[i * 2 + 1];
      if (t1 >= t0) {
        times.push(Number(t1 - t0) / 1e6);
      }
    }
    readBuf.unmap();
    times.sort((a, b) => a - b);
    return times.length > 0 ? times[Math.floor(times.length / 2)] : 0;
  } finally {
    querySet.destroy();
    resolveBuf.destroy();
    readBuf.destroy();
    markerBuf.destroy();
  }
}

function unwrapTex(value) {
  return value && value.gpu_texture ? value.gpu_texture : value;
}

function attachKeepSink(device, graph, texId, sinkBuf, keepPipe) {
  const keepNode = graph.add("PP3/keep", {}, (_d, res, ctx) => {
    const bg = device.createBindGroup({
      layout: keepPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: unwrapTex(res.get(texId)).createView() },
        { binding: 1, resource: { buffer: res.get(sinkBuf) } }
      ]
    });
    const p = ctx.encoder.beginComputePass();
    p.setPipeline(keepPipe);
    p.setBindGroup(0, bg);
    p.dispatchWorkgroups(1);
    p.end();
  });
  keepNode.read(texId);
  keepNode.write(sinkBuf);
}

export async function runPostProcessL2GpuOracle() {
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) {
    throw new Error("No WebGPU adapter");
  }
  const features = [];
  if (adapter.features.has("timestamp-query")) {
    features.push("timestamp-query");
  }
  const device = await adapter.requestDevice({ requiredFeatures: features });
  const errors = [];
  device.addEventListener("uncapturederror", (e) => errors.push(`PP3-GPU: ${String(e.error?.message ?? e.error)}`));
  const graphics = new GraphicsContext(device);

  const dof = new DiaphragmDofPass(device);
  const mb = new MotionBlurPass(device);
  await Promise.all([dof.preparePipelines(), mb.preparePipelines()]);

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

  const gates = {};
  const metrics = {};

  try {
    // --- Gate 1: Diaphragm DoF 3-Plane Test (Sharp Focus >= 48 dB PSNR, <1% Far Bleed, Smooth Near Bleed) ---
    {
      const W = 256;
      const H = 256;
      const near = 0.1;
      // Three depth strips:
      //   x in [0, 80):    Near bright orange card at Z = 1.6 m (revZ = 0.0625)
      //   x in [80, 176):  In-focus dark checkerboard at Z = 5.0 m (revZ = 0.02)
      //   x in [176, 256): Bright far background at Z = 40.0 m (revZ = 0.0025)
      const sceneTex = device.createTexture({
        size: [W, H],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
      });
      const depthTex = device.createTexture({
        size: [W, H],
        format: "depth32float",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
      });
      const readOutTex = device.createTexture({
        size: [W, H],
        format: "rgba16float",
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC
      });

      const refColor = (x, y) => {
        if (x < 80) {
          return [4.0, 1.2, 0.2, 1.0];
        }
        if (x < 176) {
          // Dark sharp checkerboard on focus plane (edge at x=174..175 is dark 0.05 right next to bright far 10.0!)
          if (x >= 166) {
            return [0.05, 0.05, 0.05, 1.0];
          }
          const chk = ((x >> 2) + (y >> 2)) & 1;
          return chk ? [0.45, 0.45, 0.45, 1.0] : [0.08, 0.08, 0.08, 1.0];
        }
        return [10.0, 10.0, 10.0, 1.0];
      };
      writeRgba16fTexture(device, sceneTex, W, H, refColor);
      renderDepthRegions(
        device,
        depthTex,
        W,
        H,
        `if (px.x < 80) { return 0.0625; } if (px.x < 176) { return 0.02; } return 0.0025;`
      );

      const settings = {
        ...DEFAULT_DEPTH_OF_FIELD_SETTINGS,
        enabled: true,
        focalLengthMm: 50,
        apertureFStop: 1.4,
        focusDistanceM: 5.0,
        sensorHeightMm: 24,
        maxBokehRadiusPx: 20,
        bladeCount: 6,
        bladeCurvature: 0.2,
        quality: "balanced"
      };
      const g = new FrameGraph();
      const sId = g.import_resource("scene", { kind: "imported", label: "scene" }, sceneTex);
      const dId = g.import_resource("depth", { kind: "imported", label: "depth" }, depthTex);
      const outImport = g.import_resource("out", { kind: "imported", label: "out" }, readOutTex);
      const dofOut = dof.addToGraph(g, {
        scene: sId,
        depth: dId,
        width: W,
        height: H,
        depthWidth: W,
        depthHeight: H,
        enabled: true,
        settings,
        cameraNear: near,
        isInfiniteFar: true
      });
      const cp = g.add("DoF/copy", {}, (_d, res, ctx) => {
        ctx.encoder.gpu_encoder.copyTextureToTexture(
          { texture: unwrapTex(res.get(dofOut)) },
          { texture: unwrapTex(res.get(outImport)) },
          [W, H, 1]
        );
      });
      cp.read(dofOut);
      cp.write(outImport);

      const compiled = g.compile();
      const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      cmd.encodeCompiledGraph(compiled);
      cmd.finish();
      await cmd.gpuDone;

      const pixels = await readRgba16fTexture(device, readOutTex, W, H);
      // 1. In-focus center region x in [115, 160], y in [64, 192] -> PSNR >= 48 dB
      let mseSum = 0;
      let mseCount = 0;
      for (let y = 64; y < 192; y++) {
        for (let x = 115; x < 160; x++) {
          const [rr, rg, rb] = refColor(x, y);
          const idx = (y * W + x) * 4;
          mseSum +=
            (pixels[idx] - rr) ** 2 +
            (pixels[idx + 1] - rg) ** 2 +
            (pixels[idx + 2] - rb) ** 2;
          mseCount += 3;
        }
      }
      const mse = mseSum / mseCount;
      const psnr = mse < 1e-12 ? 100.0 : 10 * Math.log10(1.0 / mse);

      // 2. Anti-background-bleeding: 2 px inside sharp dark edge (x = 173, y = 128)
      let bleedSum = 0;
      for (let y = 96; y < 160; y++) {
        const idx = (y * W + 173) * 4;
        bleedSum += Math.max(0, pixels[idx] - 0.05);
      }
      const farBleedIntoSharp = bleedSum / 64;

      // 3. Near foreground natural semi-transparent bleed onto sharp plane (x = 83, y = 128)
      let nearBleedRed = 0;
      for (let y = 96; y < 160; y++) {
        const idx = (y * W + 83) * 4;
        nearBleedRed += pixels[idx];
      }
      nearBleedRed /= 64;

      metrics.dofInFocusPsnrDb = Number(psnr.toFixed(2));
      metrics.dofFarBleedIntoSharp = Number(farBleedIntoSharp.toFixed(5));
      metrics.dofNearBleedRed = Number(nearBleedRed.toFixed(4));
      gates.diaphragmDofFocusAndNoBleed =
        psnr >= 48.0 && farBleedIntoSharp < 0.01 && nearBleedRed > 0.6 && nearBleedRed < 3.6;

      sceneTex.destroy();
      depthTex.destroy();
      readOutTex.destroy();
    }

    // --- Gate 2: Hexagonal Diaphragm Bokeh Verification (6-blade polygon anisotropy) ---
    {
      const W = 256;
      const H = 256;
      const near = 0.1;
      const sceneTex = device.createTexture({
        size: [W, H],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
      });
      const depthTex = device.createTexture({
        size: [W, H],
        format: "depth32float",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
      });
      const readOutTex = device.createTexture({
        size: [W, H],
        format: "rgba16float",
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC
      });

      // Tiny 4x4 pinpoint bright streetlamp at center on far plane Z = 50 m
      writeRgba16fTexture(device, sceneTex, W, H, (x, y) => {
        if (Math.abs(x - 128) <= 2 && Math.abs(y - 128) <= 2) {
          return [40.0, 32.0, 20.0, 1.0];
        }
        return [0.0, 0.0, 0.0, 1.0];
      });
      renderDepthRegions(device, depthTex, W, H, `return 0.002;`);

      const settings = {
        ...DEFAULT_DEPTH_OF_FIELD_SETTINGS,
        enabled: true,
        focalLengthMm: 85,
        apertureFStop: 1.4,
        focusDistanceM: 3.0,
        sensorHeightMm: 24,
        maxBokehRadiusPx: 24,
        bladeCount: 6,
        bladeCurvature: 0.0,
        quality: "high"
      };
      const g = new FrameGraph();
      const sId = g.import_resource("scene", { kind: "imported", label: "scene" }, sceneTex);
      const dId = g.import_resource("depth", { kind: "imported", label: "depth" }, depthTex);
      const outImport = g.import_resource("out", { kind: "imported", label: "out" }, readOutTex);
      const dofOut = dof.addToGraph(g, {
        scene: sId,
        depth: dId,
        width: W,
        height: H,
        depthWidth: W,
        depthHeight: H,
        enabled: true,
        settings,
        cameraNear: near,
        isInfiniteFar: true
      });
      const cp = g.add("DoF/hexCopy", {}, (_d, res, ctx) => {
        ctx.encoder.gpu_encoder.copyTextureToTexture(
          { texture: unwrapTex(res.get(dofOut)) },
          { texture: unwrapTex(res.get(outImport)) },
          [W, H, 1]
        );
      });
      cp.read(dofOut);
      cp.write(outImport);

      const compiled = g.compile();
      const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      cmd.encodeCompiledGraph(compiled);
      cmd.finish();
      await cmd.gpuDone;

      const pixels = await readRgba16fTexture(device, readOutTex, W, H);
      // Sample at radius r = 21 px (just outside hex flat edge 24*cos(30)=20.78, inside hex vertex 24.0)
      const rTest = 21.5;
      let vertexEnergy = 0;
      let edgeEnergy = 0;
      for (let k = 0; k < 6; k++) {
        const edgeAngle = (k * Math.PI) / 3;
        const vertAngle = edgeAngle + Math.PI / 6;
        const ex = Math.round(128 + Math.cos(edgeAngle) * rTest);
        const ey = Math.round(128 + Math.sin(edgeAngle) * rTest);
        const vx = Math.round(128 + Math.cos(vertAngle) * rTest);
        const vy = Math.round(128 + Math.sin(vertAngle) * rTest);
        edgeEnergy += pixels[(ey * W + ex) * 4];
        vertexEnergy += pixels[(vy * W + vx) * 4];
      }
      vertexEnergy /= 6;
      edgeEnergy /= 6;
      const centerEnergy = pixels[(128 * W + 128) * 4];

      metrics.dofHexCenterEnergy = Number(centerEnergy.toFixed(4));
      metrics.dofHexVertexEnergy = Number(vertexEnergy.toFixed(4));
      metrics.dofHexEdgeEnergy = Number(edgeEnergy.toFixed(4));
      gates.diaphragmPolygonalBokeh = centerEnergy > 0.2 && vertexEnergy > edgeEnergy * 1.35 + 0.005;

      sceneTex.destroy();
      depthTex.destroy();
      readOutTex.destroy();
    }

    // --- Gate 3: McGuire 2014 Motion Blur Direction & Anti-Background-Bleed ---
    {
      const W = 256;
      const H = 256;
      const near = 0.1;
      const sceneTex = device.createTexture({
        size: [W, H],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
      });
      const depthTex = device.createTexture({
        size: [W, H],
        format: "depth32float",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
      });
      const seedTex = device.createTexture({
        size: [W, H],
        format: "rg32uint",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
      });
      const readOutTex = device.createTexture({
        size: [W, H],
        format: "rgba16float",
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC
      });

      // Top half (y < 128): bright red moving block x in [100, 140], Z = 2.5 m, motion = +18 px horizontally, over dark static bg Z = 20 m.
      // Bottom half (y >= 128): static dark pillar x in [100, 140], Z = 2.0 m, motion = 0, in front of fast-moving bright white bg Z = 20 m (+18 px).
      writeRgba16fTexture(device, sceneTex, W, H, (x, y) => {
        if (y < 128) {
          return x >= 100 && x < 140 ? [4.0, 0.1, 0.1, 1.0] : [0.05, 0.05, 0.05, 1.0];
        }
        return x >= 100 && x < 140 ? [0.05, 0.05, 0.05, 1.0] : [8.0, 8.0, 8.0, 1.0];
      });
      renderDepthRegions(
        device,
        depthTex,
        W,
        H,
        `if (px.x >= 100 && px.x < 140) { return select(0.05, 0.04, px.y < 128); } return 0.005;`
      );
      const motionUvX = (18 / W) * 2.0; // With shutterAngleRatio=0.5, 60fps => exactly +18 px!
      const moveSeed = packTemporalSeedCpu(motionUvX, 0, 0.04);
      const staticSeed = packTemporalSeedCpu(0, 0, 0.05);
      writeRg32uTexture(device, seedTex, W, H, (x, y) => {
        if (y < 128) {
          return x >= 100 && x < 140 ? moveSeed : staticSeed;
        }
        return x >= 100 && x < 140 ? staticSeed : moveSeed;
      });

      const settings = {
        ...DEFAULT_MOTION_BLUR_SETTINGS,
        enabled: true,
        shutterAngleRatio: 0.5,
        maxBlurRadiusPx: 24,
        sampleCount: 15,
        targetFps: 60
      };
      const g = new FrameGraph();
      const sId = g.import_resource("scene", { kind: "imported", label: "scene" }, sceneTex);
      const dId = g.import_resource("depth", { kind: "imported", label: "depth" }, depthTex);
      const vId = g.import_resource("seed", { kind: "imported", label: "seed" }, seedTex);
      const outImport = g.import_resource("out", { kind: "imported", label: "out" }, readOutTex);
      const mbOut = mb.addToGraph(g, {
        scene: sId,
        depth: dId,
        seed: vId,
        width: W,
        height: H,
        depthWidth: W,
        depthHeight: H,
        seedWidth: W,
        seedHeight: H,
        enabled: true,
        settings,
        cameraNear: near,
        isInfiniteFar: true,
        actualFps: 60,
        frameIndex: 1
      });
      const cp = g.add("MB/copy", {}, (_d, res, ctx) => {
        ctx.encoder.gpu_encoder.copyTextureToTexture(
          { texture: unwrapTex(res.get(mbOut)) },
          { texture: unwrapTex(res.get(outImport)) },
          [W, H, 1]
        );
      });
      cp.read(mbOut);
      cp.write(outImport);

      const compiled = g.compile();
      const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      cmd.encodeCompiledGraph(compiled);
      cmd.finish();
      await cmd.gpuDone;

      const pixels = await readRgba16fTexture(device, readOutTex, W, H);
      // 1. Moving block top half smears horizontally into x = 148 (8 px outside right edge), y = 64
      let smearHoriz = 0;
      for (let y = 40; y < 88; y++) {
        smearHoriz += pixels[(y * W + 148) * 4];
      }
      smearHoriz /= 48;

      // 2. Zero vertical smear above moving block (x = 120, y = 4 -> well outside 18 px horizontal motion)
      // Check static foreground pillar bottom half (x = 104..136, y = 192 -> 4 px inside static pillar in front of moving white bg!)
      let staticPillarBleed = 0;
      let pillarCount = 0;
      for (let y = 160; y < 224; y++) {
        for (let x = 102; x < 138; x++) {
          staticPillarBleed += Math.max(0, pixels[(y * W + x) * 4] - 0.05);
          pillarCount++;
        }
      }
      staticPillarBleed /= pillarCount;

      metrics.mbMovingBlockTrailRed = Number(smearHoriz.toFixed(4));
      metrics.mbStaticPillarBleed = Number(staticPillarBleed.toFixed(5));
      gates.mcGuireMotionBlurAndNoBleed = smearHoriz > 0.35 && staticPillarBleed < 0.01;

      sceneTex.destroy();
      depthTex.destroy();
      seedTex.destroy();
      readOutTex.destroy();
    }

    // --- Gate 4: A5 Zero-Cost Idle ---
    {
      const idleGraph = new FrameGraph();
      const dummy = device.createTexture({ size: [4, 4], format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING });
      const s = idleGraph.import_resource("s", { kind: "imported", label: "s" }, dummy);
      const afterDof = dof.addToGraph(idleGraph, {
        scene: s,
        depth: s,
        width: 1920,
        height: 1080,
        depthWidth: 1920,
        depthHeight: 1080,
        enabled: false
      });
      const afterMb = mb.addToGraph(idleGraph, {
        scene: afterDof,
        depth: s,
        seed: s,
        width: 1920,
        height: 1080,
        depthWidth: 1920,
        depthHeight: 1080,
        seedWidth: 1920,
        seedHeight: 1080,
        enabled: false
      });
      metrics.a5IdlePassCount = idleGraph.compile().dump().passes.length;
      gates.a5ZeroCostIdle = afterDof === s && afterMb === s && metrics.a5IdlePassCount === 0;
      dummy.destroy();
    }

    // --- Gate 4b: FSR3 Non-1:1 Depth & Seed Scaling (0.75x internal -> 1.0x output) ---
    {
      const outW = 256;
      const outH = 256;
      const intW = 192; // 0.75x internal resolution
      const intH = 192;
      const near = 0.1;
      const sceneTex = device.createTexture({
        size: [outW, outH],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
      });
      const depthTex = device.createTexture({
        size: [intW, intH],
        format: "depth32float",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
      });
      const seedTex = device.createTexture({
        size: [intW, intH],
        format: "rg32uint",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
      });
      const readOutTex = device.createTexture({
        size: [outW, outH],
        format: "rgba16float",
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC
      });

      writeRgba16fTexture(device, sceneTex, outW, outH, (x) =>
        x < 128 ? [0.1, 0.1, 0.1, 1.0] : [6.0, 6.0, 6.0, 1.0]
      );
      // Left half sharp focus (Z=5m), right half far (Z=40m) at 0.75x internal resolution (x < 96)
      renderDepthRegions(device, depthTex, intW, intH, `if (px.x < 96) { return 0.02; } return 0.0025;`);
      const zeroSeed = packTemporalSeedCpu(0, 0, 0.02);
      writeRg32uTexture(device, seedTex, intW, intH, () => zeroSeed);

      const g = new FrameGraph();
      const sId = g.import_resource("scene", { kind: "imported", label: "scene" }, sceneTex);
      const dId = g.import_resource("depth", { kind: "imported", label: "depth" }, depthTex);
      const vId = g.import_resource("seed", { kind: "imported", label: "seed" }, seedTex);
      const outImport = g.import_resource("out", { kind: "imported", label: "out" }, readOutTex);
      const dofOut = dof.addToGraph(g, {
        scene: sId,
        depth: dId,
        width: outW,
        height: outH,
        depthWidth: intW,
        depthHeight: intH,
        enabled: true,
        settings: { ...DEFAULT_DEPTH_OF_FIELD_SETTINGS, enabled: true, apertureFStop: 1.4, focusDistanceM: 5.0 },
        cameraNear: near,
        isInfiniteFar: true
      });
      const mbOut = mb.addToGraph(g, {
        scene: dofOut,
        depth: dId,
        seed: vId,
        width: outW,
        height: outH,
        depthWidth: intW,
        depthHeight: intH,
        seedWidth: intW,
        seedHeight: intH,
        enabled: true,
        settings: { ...DEFAULT_MOTION_BLUR_SETTINGS, enabled: true },
        cameraNear: near,
        isInfiniteFar: true,
        actualFps: 60
      });
      const cp = g.add("PP3/fsr3Copy", {}, (_d, res, ctx) => {
        ctx.encoder.gpu_encoder.copyTextureToTexture(
          { texture: unwrapTex(res.get(mbOut)) },
          { texture: unwrapTex(res.get(outImport)) },
          [outW, outH, 1]
        );
      });
      cp.read(mbOut);
      cp.write(outImport);

      const compiled = g.compile();
      const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      cmd.encodeCompiledGraph(compiled);
      cmd.finish();
      await cmd.gpuDone;

      const pixels = await readRgba16fTexture(device, readOutTex, outW, outH);
      // Verify 0.75x internal depth aligned at output x = 124 (4 px left of 128 boundary): dark sharp stays 0.1, zero bleed, zero NaN!
      let sharpBleed = 0;
      let nonFinite = 0;
      for (let y = 32; y < 224; y++) {
        const idx = (y * outW + 124) * 4;
        if (!Number.isFinite(pixels[idx])) {
          nonFinite++;
        } else {
          sharpBleed += Math.max(0, pixels[idx] - 0.1);
        }
      }
      sharpBleed /= 192;
      metrics.fsr3Scale075SharpBleed = Number(sharpBleed.toFixed(5));
      metrics.fsr3Scale075NonFinite = nonFinite;
      gates.fsr3NonNativeScaling = nonFinite === 0 && sharpBleed < 0.01;

      sceneTex.destroy();
      depthTex.destroy();
      seedTex.destroy();
      readOutTex.destroy();
    }

    // --- Gate 5: 1920x1080 Real GPU Timestamp Budgets ---
    {
      const W = 1920;
      const H = 1080;
      const near = 0.1;
      const hdrTex = device.createTexture({
        size: [W, H],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING
      });
      const depthMixedTex = device.createTexture({
        size: [W, H],
        format: "depth32float",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
      });
      // Realistic cinematic depth distribution: middle 50% in focus (Z = 5m), top/bottom far/near bokeh
      renderDepthRegions(
        device,
        depthMixedTex,
        W,
        H,
        `if (px.y < 360) { return 0.0025; } if (px.y < 900) { return 0.02; } return 0.05;`
      );
      const depthFullBlurTex = device.createTexture({
        size: [W, H],
        format: "depth32float",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
      });
      renderDepthRegions(device, depthFullBlurTex, W, H, `return 0.0025;`);

      const seedStaticTex = device.createTexture({
        size: [W, H],
        format: "rg32uint",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
      });
      const seedMotionTex = device.createTexture({
        size: [W, H],
        format: "rg32uint",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
      });
      const zeroSeed = packTemporalSeedCpu(0, 0, 0.02);
      const panSeed = packTemporalSeedCpu((18 / W) * 2.0, 0, 0.02);
      // Fill seed textures on GPU cleanly via compute (fast at 1080p)
      const fillSeedMod = device.createShaderModule({
        code: /* wgsl */ `
          struct Fill { w0: u32, w1: u32, width: u32, height: u32 }
          @group(0) @binding(0) var<uniform> f: Fill;
          @group(0) @binding(1) var dst: texture_storage_2d<rg32uint, write>;
          @compute @workgroup_size(8, 8)
          fn main(@builtin(global_invocation_id) id: vec3u) {
            if (id.x >= f.width || id.y >= f.height) { return; }
            textureStore(dst, vec2i(id.xy), vec4u(f.w0, f.w1, 0u, 0u));
          }
        `
      });
      const fillSeedPipe = device.createComputePipeline({
        layout: "auto",
        compute: { module: fillSeedMod, entryPoint: "main" }
      });
      const seedStaticStore = device.createTexture({
        size: [W, H],
        format: "rg32uint",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING
      });
      const seedMotionStore = device.createTexture({
        size: [W, H],
        format: "rg32uint",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING
      });
      const fillSeedTex = (tex, pair) => {
        const u = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        device.queue.writeBuffer(u, 0, new Uint32Array([pair[0], pair[1], W, H]));
        const bg = device.createBindGroup({
          layout: fillSeedPipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: u } },
            { binding: 1, resource: tex.createView() }
          ]
        });
        const enc = device.createCommandEncoder();
        const p = enc.beginComputePass();
        p.setPipeline(fillSeedPipe);
        p.setBindGroup(0, bg);
        p.dispatchWorkgroups(Math.ceil(W / 8), Math.ceil(H / 8));
        p.end();
        device.queue.submit([enc.finish()]);
        u.destroy();
      };
      fillSeedTex(seedStaticStore, zeroSeed);
      fillSeedTex(seedMotionStore, panSeed);
      seedStaticTex.destroy();
      seedMotionTex.destroy();

      const sinkBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE });

      // 5a. DoF Balanced (realistic mixed focus/blur 1080p)
      const dofMixedGraph = new FrameGraph();
      const s1 = dofMixedGraph.import_resource("hdr", { kind: "imported", label: "hdr" }, hdrTex);
      const d1 = dofMixedGraph.import_resource("d", { kind: "imported", label: "d" }, depthMixedTex);
      const k1 = dofMixedGraph.import_resource("k", { kind: "imported", label: "k" }, sinkBuf);
      const dofMixedOut = dof.addToGraph(dofMixedGraph, {
        scene: s1,
        depth: d1,
        width: W,
        height: H,
        depthWidth: W,
        depthHeight: H,
        enabled: true,
        settings: {
          ...DEFAULT_DEPTH_OF_FIELD_SETTINGS,
          enabled: true,
          apertureFStop: 2.0,
          focusDistanceM: 5.0,
          maxBokehRadiusPx: 20,
          bladeCount: 7,
          quality: "balanced"
        },
        cameraNear: near,
        isInfiniteFar: true
      });
      attachKeepSink(device, dofMixedGraph, dofMixedOut, k1, keepPipe);
      const compiledDofMixed = dofMixedGraph.compile();
      // Prime GPU P0 boost clock before first timed measurement (prevents P8 300 MHz idle clock skew on Turing)
      await measureWorkloadGpuMs(graphics, (cmd) => cmd.encodeCompiledGraph(compiledDofMixed), 36, 12);
      const dofBalancedMs = await measureWorkloadGpuMs(graphics, (cmd) => cmd.encodeCompiledGraph(compiledDofMixed));

      // 5b. DoF Worst-Case Full-Screen f/1.4 Blur (1080p)
      const dofWorstGraph = new FrameGraph();
      const s2 = dofWorstGraph.import_resource("hdr", { kind: "imported", label: "hdr" }, hdrTex);
      const d2 = dofWorstGraph.import_resource("d", { kind: "imported", label: "d" }, depthFullBlurTex);
      const k2 = dofWorstGraph.import_resource("k", { kind: "imported", label: "k" }, sinkBuf);
      const dofWorstOut = dof.addToGraph(dofWorstGraph, {
        scene: s2,
        depth: d2,
        width: W,
        height: H,
        depthWidth: W,
        depthHeight: H,
        enabled: true,
        settings: {
          ...DEFAULT_DEPTH_OF_FIELD_SETTINGS,
          enabled: true,
          apertureFStop: 1.4,
          focusDistanceM: 5.0,
          maxBokehRadiusPx: 20,
          bladeCount: 7,
          quality: "balanced"
        },
        cameraNear: near,
        isInfiniteFar: true
      });
      attachKeepSink(device, dofWorstGraph, dofWorstOut, k2, keepPipe);
      const compiledDofWorst = dofWorstGraph.compile();
      const dofWorstMs = await measureWorkloadGpuMs(graphics, (cmd) => cmd.encodeCompiledGraph(compiledDofWorst));

      // 5c. Motion Blur Static Tile Early-Out (1080p)
      const mbStaticGraph = new FrameGraph();
      const s3 = mbStaticGraph.import_resource("hdr", { kind: "imported", label: "hdr" }, hdrTex);
      const d3 = mbStaticGraph.import_resource("d", { kind: "imported", label: "d" }, depthMixedTex);
      const v3 = mbStaticGraph.import_resource("v", { kind: "imported", label: "v" }, seedStaticStore);
      const k3 = mbStaticGraph.import_resource("k", { kind: "imported", label: "k" }, sinkBuf);
      const mbStaticOut = mb.addToGraph(mbStaticGraph, {
        scene: s3,
        depth: d3,
        seed: v3,
        width: W,
        height: H,
        depthWidth: W,
        depthHeight: H,
        seedWidth: W,
        seedHeight: H,
        enabled: true,
        settings: { ...DEFAULT_MOTION_BLUR_SETTINGS, enabled: true, sampleCount: 15 },
        cameraNear: near,
        isInfiniteFar: true,
        actualFps: 60
      });
      attachKeepSink(device, mbStaticGraph, mbStaticOut, k3, keepPipe);
      const compiledMbStatic = mbStaticGraph.compile();
      const mbStaticMs = await measureWorkloadGpuMs(graphics, (cmd) => cmd.encodeCompiledGraph(compiledMbStatic));

      // 5d. Motion Blur Full-Screen Panning (15-tap, 1080p)
      const mbMotionGraph = new FrameGraph();
      const s4 = mbMotionGraph.import_resource("hdr", { kind: "imported", label: "hdr" }, hdrTex);
      const d4 = mbMotionGraph.import_resource("d", { kind: "imported", label: "d" }, depthMixedTex);
      const v4 = mbMotionGraph.import_resource("v", { kind: "imported", label: "v" }, seedMotionStore);
      const k4 = mbMotionGraph.import_resource("k", { kind: "imported", label: "k" }, sinkBuf);
      const mbMotionOut = mb.addToGraph(mbMotionGraph, {
        scene: s4,
        depth: d4,
        seed: v4,
        width: W,
        height: H,
        depthWidth: W,
        depthHeight: H,
        seedWidth: W,
        seedHeight: H,
        enabled: true,
        settings: { ...DEFAULT_MOTION_BLUR_SETTINGS, enabled: true, sampleCount: 15 },
        cameraNear: near,
        isInfiniteFar: true,
        actualFps: 60
      });
      attachKeepSink(device, mbMotionGraph, mbMotionOut, k4, keepPipe);
      const compiledMbMotion = mbMotionGraph.compile();
      const mbFullMotionMs = await measureWorkloadGpuMs(graphics, (cmd) => cmd.encodeCompiledGraph(compiledMbMotion));

      metrics.dofBalanced1080pMs = Number(dofBalancedMs.toFixed(4));
      metrics.dofWorst1080pMs = Number(dofWorstMs.toFixed(4));
      metrics.motionBlurStatic1080pMs = Number(mbStaticMs.toFixed(4));
      metrics.motionBlurFull1080pMs = Number(mbFullMotionMs.toFixed(4));

      gates.perf1080pBudgets =
        dofBalancedMs > 0.01 &&
        dofBalancedMs <= 0.65 &&
        dofWorstMs <= 1.1 &&
        mbStaticMs > 0.005 &&
        mbStaticMs <= 0.24 &&
        mbStaticMs < mbFullMotionMs &&
        mbFullMotionMs > 0.01 &&
        mbFullMotionMs <= 0.42;

      hdrTex.destroy();
      depthMixedTex.destroy();
      depthFullBlurTex.destroy();
      seedStaticStore.destroy();
      seedMotionStore.destroy();
      sinkBuf.destroy();
    }
  } finally {
    dof.destroy();
    mb.destroy();
    graphics.destroy();
  }

  const passed = errors.length === 0 && Object.values(gates).every(Boolean);
  if (!passed) {
    throw new Error(
      `PP3 GPU oracle failed: gates=${JSON.stringify(gates)} metrics=${JSON.stringify(metrics)} errors=${JSON.stringify(errors)}`
    );
  }
  return { passed, gates, metrics, errors };
}
