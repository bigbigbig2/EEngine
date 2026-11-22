// X3: BC-compressed texture arrays for the impostor atlas pool.
//
// Question (implementation design, platform experiments X3): is texture-compression-bc
// available, can the 4-pool layout (albedo BC3, normal BC5, depth+coverage BC5,
// visibility BC3 at half resolution) be allocated as 2048^2 x N-layer arrays with mips,
// how fast does it upload, and what does sampling cost compared with uncompressed
// formats (24-fetch march pattern and 4-fetch surface pattern)?
window.vegLabX3 = async function (lab) {
  lab.adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
  const adapter = lab.adapter;
  const limitKeys = [
    "maxTextureDimension2D",
    "maxTextureArrayLayers",
    "maxBufferSize",
    "maxStorageBufferBindingSize",
    "maxStorageBuffersPerShaderStage",
    "maxSampledTexturesPerShaderStage",
    "maxBindGroups",
    "maxComputeWorkgroupsPerDimension",
    "maxColorAttachmentBytesPerSample",
  ];
  const out = {
    features: [...adapter.features].sort(),
    limits: Object.fromEntries(limitKeys.map((key) => [key, adapter.limits[key]])),
    bc: adapter.features.has("texture-compression-bc"),
    astc: adapter.features.has("texture-compression-astc"),
  };
  lab.progress(`X3 features: bc=${out.bc} astc=${out.astc} layers=${out.limits.maxTextureArrayLayers}`);
  if (!out.bc) {
    return out;
  }
  const device = await lab.device(["texture-compression-bc", "timestamp-query"], {
    maxTextureArrayLayers: adapter.limits.maxTextureArrayLayers,
  });
  const random = lab.randomBytes(16 << 20);
  const blockBytes = { "bc3-rgba-unorm": 16, "bc5-rg-unorm": 16, rg8unorm: 2, rgba8unorm: 4 };
  const compressed = (format) => format.startsWith("bc");
  const layout = (format, width, height) =>
    compressed(format)
      ? { bytesPerRow: (width / 4) * blockBytes[format], rowsPerImage: height / 4 }
      : { bytesPerRow: width * blockBytes[format], rowsPerImage: height };
  const levelBytes = (format, size) => {
    const l = layout(format, size, size);
    return l.bytesPerRow * l.rowsPerImage;
  };
  const POOL = [
    ["bc3-rgba-unorm", 2048, 10],
    ["bc5-rg-unorm", 2048, 10],
    ["bc5-rg-unorm", 2048, 10],
    ["bc3-rgba-unorm", 1024, 9],
  ];
  const create = (format, size, mips, layers) =>
    device.createTexture({
      size: [size, size, layers],
      format,
      mipLevelCount: mips,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
  const fill = (texture, format, size, mips, layers, levelsToFill = mips) => {
    for (let layer = 0; layer < layers; layer++) {
      for (let level = 0; level < levelsToFill; level++) {
        const s = Math.max(4, size >> level);
        device.queue.writeTexture(
          { texture, mipLevel: level, origin: [0, 0, layer] },
          random,
          layout(format, s, s),
          [s, s, 1],
        );
      }
    }
  };

  // 1) Allocation of the full pool at several layer counts (last layer written to force commit).
  out.allocation = [];
  for (const layers of [16, 64]) {
    device.pushErrorScope("validation");
    device.pushErrorScope("out-of-memory");
    const textures = POOL.map(([format, size, mips]) => create(format, size, mips, layers));
    POOL.forEach(([format, size], i) => {
      device.queue.writeTexture(
        { texture: textures[i], origin: [0, 0, layers - 1] },
        random,
        layout(format, size, size),
        [size, size, 1],
      );
    });
    await device.queue.onSubmittedWorkDone();
    const oom = await device.popErrorScope();
    const validation = await device.popErrorScope();
    let bytes = 0;
    for (const [format, size, mips] of POOL) {
      for (let level = 0; level < mips; level++) {
        bytes += levelBytes(format, Math.max(4, size >> level)) * layers;
      }
    }
    out.allocation.push({
      layers,
      mib: bytes / 2 ** 20,
      ok: !oom && !validation,
      error: (oom ?? validation)?.message,
    });
    lab.progress(
      `X3 allocate ${layers} layers (${(bytes / 2 ** 20).toFixed(0)} MiB): ${!oom && !validation ? "ok" : "FAILED"}`,
    );
    textures.forEach((texture) => texture.destroy());
  }

  // 2) Upload throughput: mip0 of 16 layers of every pool texture, then 8 MiB per-frame slices.
  {
    const textures = POOL.map(([format, size, mips]) => create(format, size, mips, 16));
    let bytes = 0;
    const start = performance.now();
    POOL.forEach(([format, size, mips], i) => {
      fill(textures[i], format, size, mips, 16, 1);
      bytes += levelBytes(format, size) * 16;
    });
    await device.queue.onSubmittedWorkDone();
    const ms = performance.now() - start;
    const slices = [];
    for (let run = 0; run < 12; run++) {
      const t0 = performance.now();
      for (let layer = 0; layer < 2; layer++) {
        device.queue.writeTexture(
          { texture: textures[0], origin: [0, 0, (run * 2 + layer) % 16] },
          random,
          layout("bc3-rgba-unorm", 2048, 2048),
          [2048, 2048, 1],
        );
      }
      await device.queue.onSubmittedWorkDone();
      slices.push(performance.now() - t0);
    }
    out.upload = {
      mib: bytes / 2 ** 20,
      ms,
      mibPerSecond: bytes / 2 ** 20 / (ms / 1000),
      eightMiBSlice: lab.summarize(slices.slice(2)),
    };
    lab.progress(
      `X3 upload ${out.upload.mib.toFixed(0)} MiB in ${ms.toFixed(0)} ms; 8 MiB slice ${out.upload.eightMiBSlice.median.toFixed(2)} ms`,
    );
    textures.forEach((texture) => texture.destroy());
  }

  // 3) Sampling cost, 1920x1080 full-screen, 8-layer arrays with full mips.
  const W = 1920;
  const H = 1080;
  const LAYERS = 8;
  const sampleTextures = {};
  for (const [name, format, size, mips] of [
    ["bc5", "bc5-rg-unorm", 2048, 10],
    ["bc3", "bc3-rgba-unorm", 2048, 10],
    ["bc3Half", "bc3-rgba-unorm", 1024, 9],
    ["rg8", "rg8unorm", 2048, 10],
    ["rgba8", "rgba8unorm", 2048, 10],
    ["rgba8Half", "rgba8unorm", 1024, 9],
  ]) {
    const texture = create(format, size, mips, LAYERS);
    fill(texture, format, size, mips, LAYERS);
    sampleTextures[name] = texture;
  }
  await device.queue.onSubmittedWorkDone();
  const sampler = device.createSampler({ magFilter: "linear", minFilter: "linear", mipmapFilter: "linear" });
  const common = /* wgsl */ `
fn hash(x: u32) -> u32 {
  var h = x * 747796405u + 2891336453u;
  h = ((h >> ((h >> 28u) + 4u)) ^ h) * 277803737u;
  return (h >> 22u) ^ h;
}
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}
struct Tile { layer: i32, uv: vec2f }
fn tile(pos: vec2f) -> Tile {
  let t = vec2u(pos) / 64u;
  let h = hash(t.x * 7919u + t.y * 104729u);
  let cell = vec2f(f32((h >> 4u) % 12u), f32((h >> 8u) % 12u));
  return Tile(i32(h % ${LAYERS}u), (cell + fract(pos / 64.0) * 0.9) / 12.0);
}
`;
  const march = /* wgsl */ `${common}
@group(0) @binding(0) var tex: texture_2d_array<f32>;
@group(0) @binding(1) var samp: sampler;
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec2u {
  let t = tile(pos.xy);
  var acc = 0.0;
  for (var k = 0u; k < 24u; k++) {
    acc += textureSampleLevel(tex, samp, t.uv + vec2f(0.0028, 0.0012) * f32(k), t.layer, 1.0).x;
  }
  return vec2u(bitcast<u32>(acc), 0u);
}
`;
  const surface = /* wgsl */ `${common}
@group(0) @binding(0) var albedo: texture_2d_array<f32>;
@group(0) @binding(1) var normal: texture_2d_array<f32>;
@group(0) @binding(2) var depth: texture_2d_array<f32>;
@group(0) @binding(3) var vis: texture_2d_array<f32>;
@group(0) @binding(4) var samp: sampler;
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec2u {
  let t = tile(pos.xy);
  let a = textureSampleLevel(albedo, samp, t.uv, t.layer, 1.0);
  let n = textureSampleLevel(normal, samp, t.uv, t.layer, 1.0);
  let d = textureSampleLevel(depth, samp, t.uv, t.layer, 1.0);
  let v = textureSampleLevel(vis, samp, t.uv, t.layer, 0.0);
  return vec2u(bitcast<u32>(a.x + n.y + d.x + v.w), 0u);
}
`;
  const target = device.createTexture({
    size: [W, H],
    format: "rg32uint",
    usage: GPUTextureUsage.RENDER_ATTACHMENT,
  });
  const targetView = target.createView();
  const fullscreen = async (code, label) => {
    const module = await lab.module(device, code, label);
    return lab.checked(device, label, () =>
      device.createRenderPipelineAsync({
        layout: "auto",
        vertex: { module, entryPoint: "vs" },
        fragment: { module, entryPoint: "fs", targets: [{ format: "rg32uint" }] },
        primitive: { topology: "triangle-list" },
      }),
    );
  };
  const marchPipe = await fullscreen(march, "x3-march");
  const surfacePipe = await fullscreen(surface, "x3-surface");
  const view = (texture) => texture.createView({ dimension: "2d-array" });
  const measure = async (pipe, textures) => {
    const group = device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: [
        ...textures.map((texture, binding) => ({ binding, resource: view(texture) })),
        { binding: textures.length, resource: sampler },
      ],
    });
    const [result] = await lab.time(device, 1, (encoder, writes) => {
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          { view: targetView, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 0 } },
        ],
        timestampWrites: writes(0),
      });
      pass.setPipeline(pipe);
      pass.setBindGroup(0, group);
      pass.draw(3);
      pass.end();
    });
    return result;
  };
  const s = sampleTextures;
  out.sampling = {
    march24: {
      bc5: await measure(marchPipe, [s.bc5]),
      rg8: await measure(marchPipe, [s.rg8]),
      rgba8: await measure(marchPipe, [s.rgba8]),
    },
    surface4: {
      bc: await measure(surfacePipe, [s.bc3, s.bc5, s.bc5, s.bc3Half]),
      uncompressed: await measure(surfacePipe, [s.rgba8, s.rg8, s.rg8, s.rgba8Half]),
    },
  };
  lab.progress(
    `X3 march24 bc5 ${out.sampling.march24.bc5.median.toFixed(3)} / rg8 ${out.sampling.march24.rg8.median.toFixed(3)} / ` +
      `rgba8 ${out.sampling.march24.rgba8.median.toFixed(3)} ms; surface4 bc ${out.sampling.surface4.bc.median.toFixed(3)} / ` +
      `uncompressed ${out.sampling.surface4.uncompressed.median.toFixed(3)} ms`,
  );
  Object.values(sampleTextures).forEach((texture) => texture.destroy());
  device.destroy();
  return out;
};
